import { gunzipSync } from 'node:zlib'
import {
  ConfirmSubscriptionCommand,
  GetSubscriptionAttributesCommand,
  ListSubscriptionsByTopicCommand,
  SNSClient,
  SubscribeCommand,
  UnsubscribeCommand,
} from '@aws-sdk/client-sns'
import {
  CreateQueueCommand,
  DeleteMessageBatchCommand,
  DeleteQueueCommand,
  GetQueueUrlCommand,
  ListQueuesCommand,
  ListQueueTagsCommand,
  type Message,
  ReceiveMessageCommand,
  TagQueueCommand,
} from '@aws-sdk/client-sqs'
import type { Decode, Resolved } from '../../core/adapters'
import { DyeConfigError, DyeTapError, errorSummary } from '../../core/errors'
import { parsePath } from '../../core/match/path'
import { hash8 } from '../../core/taps/paths'
import type {
  SlotLease,
  SweepAction,
  SweepFilter,
  TapAdapter,
  TapHandle,
  TapHostContext,
  TapObservation,
  TapOptions,
  TapStats,
} from '../../core/taps/types'
import { ownSubscriptions } from '../allowlist'
import { clientFor } from '../clients'
import { logsFallback } from '../discover'
import { decodeBody } from '../encode'
import { explainAwsError } from '../resources'
import { sqsClient } from '../sqs/index'
import { snsAdapter } from './index'

/** Tags on every tap queue (spec §9.3). */
export const TAGS = {
  managed: 'dye-test:managed',
  owner: 'dye-test:owner',
  host: 'dye-test:host',
  topic: 'dye-test:topic',
  created: 'dye-test:created',
  heartbeat: 'dye-test:heartbeat',
  subscription: 'dye-test:subscription',
} as const

const TAG_VALUE_MAX = 256
const RECEIVE_WAIT_SECONDS = 20
/**
 * SQS can hand a message to a long poll whose client already went away (an aborted receive, a
 * killed process). Asking for a short visibility timeout on every receive makes such a message
 * visible again soon, instead of after the queue's 30 s.
 */
const RECEIVE_VISIBILITY_SECONDS = 5
/** How long a paused tap lets its in-flight long poll run before aborting it. */
const PAUSE_GRACE_MS = 2_000
const CONFIRM_WITHIN_MS = 60_000
const MAX_BACKOFF_MS = 30_000

/**
 * SQS refuses to create a queue with a name deleted in the last 60 s (`QueueDeletedRecently`), and
 * may still answer for the deleted queue meanwhile. So a tap moves to its next slot rather than
 * reuse a name that was just deleted (spec §9.3). LocalStack doesn't enforce this; AWS does.
 */
const NAME_REUSE_MS = 60_000
/** How many just-deleted slots a tap skips before giving up. */
const MAX_SKIPPED_SLOTS = 8
/** Queue names this process deleted (sweep), and when. */
const deletedQueues = new Map<string, number>()

function deletedRecently(name: string, now: number): boolean {
  const at = deletedQueues.get(name)
  if (at === undefined) return false
  if (now - at < NAME_REUSE_MS) return true
  deletedQueues.delete(name)
  return false
}

function isDeletedRecently(error: unknown): boolean {
  return /QueueDeletedRecently/.test((error as { name?: string })?.name ?? '')
}

function snsClient(ctx: Pick<TapHostContext, 'awsConfig' | 'account' | 'log'>): SNSClient {
  return clientFor(ctx, 'sns', (config) => new SNSClient(config))
}

/** The identity string: what makes two taps share a queue (spec §9.3). */
function identityOf(target: Resolved, options: TapOptions): string {
  const filter = options.filter ?? 'none'
  // The dye-prefix policy is built from the correlate path, so it's part of what's shared.
  const path = filter === 'dye-prefix' ? `|${options.correlate ?? ''}` : ''
  return `${target.arn ?? target.target}|${filter}${path}`
}

/**
 * The body filter policy for `filter: 'dye-prefix'` (spec §9.3): `$.body.order.id` becomes
 * `{"order":{"id":[{"prefix":"dye-"}]}}`.
 */
export function dyePrefixPolicy(correlate: string | undefined): Record<string, unknown> {
  const segments = correlate ? parsePath(correlate) : []
  const [root, ...keys] = segments
  if (root !== 'body' || keys.length === 0 || keys.some((k) => typeof k !== 'string')) {
    throw new DyeConfigError(
      `filter: 'dye-prefix' needs correlate to be a plain $.body.<key> path, got ${correlate ?? 'none'}.`,
    )
  }
  let policy: unknown = [{ prefix: 'dye-' }]
  for (const key of [...keys].reverse()) policy = { [key as string]: policy }
  return policy as Record<string, unknown>
}

/** Only lets the topic send to the queue. */
function queuePolicy(queueArn: string, topicArn: string): string {
  return JSON.stringify({
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'dye-test-tap',
        Effect: 'Allow',
        Principal: { Service: 'sns.amazonaws.com' },
        Action: 'sqs:SendMessage',
        Resource: queueArn,
        Condition: { ArnEquals: { 'aws:SourceArn': topicArn } },
      },
    ],
  })
}

function isMissingQueue(error: unknown): boolean {
  return /QueueDoesNotExist|NonExistentQueue/.test((error as { name?: string })?.name ?? '')
}

interface Queue {
  name: string
  url: string
  arn: string
  tags: Record<string, string>
  created: boolean
}

/** Finds the leased queue, or creates it (spec §9.3). */
async function ensureQueue(
  ctx: TapHostContext,
  name: string,
  topicArn: string,
  fifo: boolean,
): Promise<Queue> {
  const sqs = sqsClient(ctx)
  const arn = `arn:${ctx.partition}:sqs:${ctx.environment.region}:${ctx.account}:${name}`
  let url: string | undefined
  try {
    url = (await sqs.send(new GetQueueUrlCommand({ QueueName: name }))).QueueUrl
  } catch (error) {
    if (!isMissingQueue(error)) {
      throw explainAwsError(error, { action: 'sqs:GetQueueUrl', resource: `Queue ${name}` })
    }
  }
  if (url) {
    const tags = (await sqs.send(new ListQueueTagsCommand({ QueueUrl: url }))).Tags ?? {}
    if (tags[TAGS.managed] !== 'true') {
      throw new DyeTapError(
        `A queue named ${name} exists but isn't tagged ${TAGS.managed}=true, so dye-test won't use it (spec §1.4 R5).`,
      )
    }
    return { name, url, arn, tags, created: false }
  }
  const now = new Date(ctx.clock.now()).toISOString()
  const tags: Record<string, string> = {
    [TAGS.managed]: 'true',
    [TAGS.owner]: ctx.owner,
    [TAGS.host]: ctx.hostTag,
    [TAGS.created]: now,
    [TAGS.heartbeat]: now,
    ...(topicArn.length <= TAG_VALUE_MAX ? { [TAGS.topic]: topicArn } : {}),
  }
  try {
    const out = await sqs.send(
      new CreateQueueCommand({
        QueueName: name,
        Attributes: {
          MessageRetentionPeriod: '300',
          VisibilityTimeout: '30',
          SqsManagedSseEnabled: 'true',
          Policy: queuePolicy(arn, topicArn),
          ...(fifo ? { FifoQueue: 'true' } : {}),
        },
        tags,
      }),
    )
    url = out.QueueUrl
  } catch (error) {
    throw explainAwsError(error, { action: 'sqs:CreateQueue', resource: `Queue ${name}` })
  }
  if (!url) throw new DyeTapError(`CreateQueue returned no URL for ${name}.`)
  return { name, url, arn, tags, created: true }
}

interface Subscription {
  arn: string
  created: boolean
  pending: boolean
}

/** Finds the queue's subscription to the topic, or subscribes it (spec §9.3). */
async function ensureSubscription(
  ctx: TapHostContext,
  queue: Queue,
  topicArn: string,
  policy: Record<string, unknown> | undefined,
): Promise<Subscription> {
  const sns = snsClient(ctx)
  // The topic's own list is the truth: a subscription ARN in a tag can outlive a deleted and
  // recreated topic (LocalStack still describes it), and then delivers nothing.
  const found = await findSubscription(ctx, topicArn, queue.arn)
  if (found) {
    if (queue.tags[TAGS.subscription] !== found) {
      await tagQueue(ctx, queue.url, { [TAGS.subscription]: found })
    }
    return { arn: found, created: false, pending: false }
  }
  let arn: string
  try {
    const out = await sns.send(
      new SubscribeCommand({
        TopicArn: topicArn,
        Protocol: 'sqs',
        Endpoint: queue.arn,
        ReturnSubscriptionArn: true,
        Attributes: {
          // Off, so the envelope's Timestamp, MessageId and attributes arrive (spec §9.3).
          RawMessageDelivery: 'false',
          ...(policy
            ? { FilterPolicy: JSON.stringify(policy), FilterPolicyScope: 'MessageBody' }
            : {}),
        },
      }),
    )
    arn = out.SubscriptionArn ?? ''
  } catch (error) {
    throw explainAwsError(error, { action: 'sns:Subscribe', resource: `Topic ${topicArn}` })
  }
  const pending = !arn.startsWith('arn:')
  if (!pending) {
    ownSubscriptions.add(arn)
    await tagQueue(ctx, queue.url, { [TAGS.subscription]: arn })
  }
  return { arn, created: true, pending }
}

/** The subscription delivering a topic to a queue, from `ListSubscriptionsByTopic`. */
export async function findSubscription(
  ctx: Pick<TapHostContext, 'awsConfig' | 'account' | 'log'>,
  topicArn: string,
  queueArn: string,
): Promise<string | undefined> {
  const sns = snsClient(ctx)
  let token: string | undefined
  do {
    const out = await sns.send(
      new ListSubscriptionsByTopicCommand({ TopicArn: topicArn, NextToken: token }),
    )
    for (const sub of out.Subscriptions ?? []) {
      if (sub.Endpoint === queueArn && sub.SubscriptionArn?.startsWith('arn:')) {
        ownSubscriptions.add(sub.SubscriptionArn)
        return sub.SubscriptionArn
      }
    }
    token = out.NextToken
  } while (token)
  return undefined
}

async function tagQueue(
  ctx: Pick<TapHostContext, 'awsConfig' | 'account' | 'log'>,
  url: string,
  tags: Record<string, string>,
): Promise<void> {
  const fits = Object.fromEntries(
    Object.entries(tags).filter(([, value]) => value.length <= TAG_VALUE_MAX),
  )
  if (Object.keys(fits).length === 0) return
  await sqsClient(ctx).send(new TagQueueCommand({ QueueUrl: url, Tags: fits }))
}

interface Envelope {
  Type?: string
  MessageId?: string
  TopicArn?: string
  Subject?: string
  Message?: string
  Timestamp?: string
  Token?: string
  SequenceNumber?: string
  MessageAttributes?: Record<string, { Type?: string; Value?: string }>
}

/**
 * The SNS message as `body` (spec §7.4). SNS messages are text, so `gzip-json` reads the message as
 * base64 first. Content that can't be decoded as asked keeps its text, with the reason in `meta`.
 */
function decodeMessage(
  message: string,
  decode: Decode | undefined,
): { body: unknown; problem?: string } {
  const bytes =
    decode === 'gzip-json'
      ? (() => {
          try {
            return gunzipSync(Buffer.from(message, 'base64'))
          } catch {
            return undefined
          }
        })()
      : new TextEncoder().encode(message)
  if (!bytes) return { body: message, problem: "its message isn't base64 gzip" }
  const decoded = decodeBody(bytes, decode === 'gzip-json' ? 'json' : decode)
  return 'body' in decoded ? { body: decoded.body } : { body: message, problem: decoded.problem }
}

export function toObservation(
  envelope: Envelope,
  decode: Decode | undefined,
  observedAt: number,
): TapObservation {
  const { body, problem } = decodeMessage(envelope.Message ?? '', decode)
  const attributes: Record<string, string> = {}
  for (const [name, attribute] of Object.entries(envelope.MessageAttributes ?? {})) {
    attributes[name] = String(attribute.Value ?? '')
  }
  return {
    key: envelope.MessageId ?? `${envelope.Timestamp}|${envelope.Message}`,
    body,
    attributes,
    meta: {
      messageId: envelope.MessageId,
      topicArn: envelope.TopicArn,
      ...(envelope.Subject ? { subject: envelope.Subject } : {}),
      ...(envelope.SequenceNumber ? { sequenceNumber: envelope.SequenceNumber } : {}),
      ...(problem ? { decode: problem } : {}),
    },
    at: {
      ms: Date.parse(envelope.Timestamp ?? '') || observedAt,
      clock: 'aws',
      precisionMs: 1,
      source: 'sns Timestamp',
    },
    observedAt,
    raw: envelope,
  }
}

/** A leased tap queue and the loop that reads it. */
class SnsTap implements TapHandle {
  readonly createdAt: number
  readonly #ctx: TapHostContext
  readonly #topicArn: string
  readonly #fifo: boolean
  readonly #policy: Record<string, unknown> | undefined
  readonly #decode: Decode | undefined
  readonly #sink: (observation: TapObservation) => void
  readonly #lease: SlotLease
  #queue: Queue
  #coversFrom: number
  /** Messages SNS stamped before this were sent before the claim, and are discarded. */
  readonly #discardBefore: number
  readonly #stats: TapStats = { received: 0, throttles: 0, errors: 0 }
  #paused = false
  #released = false
  #receive: AbortController | undefined
  #resume: (() => void) | undefined
  #heartbeat: ReturnType<typeof setInterval> | undefined
  #grace: ReturnType<typeof setTimeout> | undefined
  readonly #stop = new AbortController()

  constructor(init: {
    ctx: TapHostContext
    topicArn: string
    fifo: boolean
    policy: Record<string, unknown> | undefined
    decode: Decode | undefined
    sink: (observation: TapObservation) => void
    lease: SlotLease
    queue: Queue
    subscription: Subscription
  }) {
    this.#ctx = init.ctx
    this.#topicArn = init.topicArn
    this.#fifo = init.fifo
    this.#policy = init.policy
    this.#decode = init.decode
    this.#sink = init.sink
    this.#lease = init.lease
    this.#queue = init.queue
    const now = init.ctx.clock.now()
    this.#discardBefore = now - init.ctx.leadMs
    if (init.subscription.created) {
      this.createdAt = now
      this.#coversFrom = now + init.ctx.warmupMs
    } else {
      this.createdAt = Date.parse(init.queue.tags[TAGS.created] ?? '') || now
      this.#coversFrom = this.#discardBefore
    }
  }

  start(): void {
    void this.#loop()
    this.#heartbeat = setInterval(() => void this.heartbeat(), this.#ctx.heartbeatMs)
    this.#heartbeat.unref?.()
  }

  coversFrom(): number {
    return this.#coversFrom
  }

  stats(): TapStats {
    return { ...this.#stats }
  }

  /**
   * Stops issuing receives. The one in flight finishes and is ingested, so a run starting soon after
   * loses nothing; only after a grace period with no run is it aborted, so the process can exit.
   */
  pause(): void {
    this.#paused = true
    if (this.#grace) return
    this.#grace = setTimeout(() => {
      this.#grace = undefined
      if (this.#paused) this.#receive?.abort()
    }, PAUSE_GRACE_MS)
    this.#grace.unref?.()
  }

  resume(): void {
    this.#paused = false
    clearTimeout(this.#grace)
    this.#grace = undefined
    this.#resume?.()
  }

  async release(): Promise<void> {
    if (this.#released) return
    this.#released = true
    this.#stop.abort()
    this.#receive?.abort()
    this.#resume?.()
    clearInterval(this.#heartbeat)
    clearTimeout(this.#grace)
    await this.#lease.release()
  }

  /** Refreshes the heartbeat tag that sweep checks (spec §11.3). */
  async heartbeat(): Promise<void> {
    try {
      await tagQueue(this.#ctx, this.#queue.url, {
        [TAGS.heartbeat]: new Date(this.#ctx.clock.now()).toISOString(),
      })
    } catch (error) {
      this.#ctx.log.debug(`tap heartbeat failed for ${this.#queue.name}: ${errorSummary(error)}`)
    }
  }

  /**
   * Waits for a pending subscription's confirmation message (cross-account topics), and confirms
   * it. Until then the subscription delivers nothing.
   */
  async awaitConfirmation(): Promise<void> {
    const deadline = this.#ctx.clock.now() + CONFIRM_WITHIN_MS
    while (this.#ctx.clock.now() < deadline) {
      const messages = await this.#receiveOnce(10)
      for (const message of messages) {
        const envelope = parseEnvelope(message)
        if (envelope?.Type === 'SubscriptionConfirmation') {
          await this.#confirm(envelope)
          await this.#delete([message])
          return
        }
      }
      await this.#delete(messages)
    }
    throw new DyeTapError(
      `The subscription from ${this.#queue.name} to ${this.#topicArn} is pending confirmation, and no confirmation arrived within ${CONFIRM_WITHIN_MS / 1000}s.`,
      { hint: "Check that the topic's policy lets the test role subscribe (spec §16.1)." },
    )
  }

  async #confirm(envelope: Envelope): Promise<void> {
    const out = await snsClient(this.#ctx).send(
      new ConfirmSubscriptionCommand({ TopicArn: this.#topicArn, Token: envelope.Token ?? '' }),
    )
    const arn = out.SubscriptionArn
    if (arn) {
      ownSubscriptions.add(arn)
      await tagQueue(this.#ctx, this.#queue.url, { [TAGS.subscription]: arn })
    }
    this.#coversFrom = this.#ctx.clock.now() + this.#ctx.warmupMs
  }

  async #receiveOnce(waitSeconds: number): Promise<Message[]> {
    const abort = new AbortController()
    this.#receive = abort
    try {
      const out = await sqsClient(this.#ctx).send(
        new ReceiveMessageCommand({
          QueueUrl: this.#queue.url,
          MaxNumberOfMessages: 10,
          WaitTimeSeconds: waitSeconds,
          VisibilityTimeout: RECEIVE_VISIBILITY_SECONDS,
        }),
        { abortSignal: abort.signal },
      )
      return out.Messages ?? []
    } finally {
      if (this.#receive === abort) this.#receive = undefined
    }
  }

  async #loop(): Promise<void> {
    let backoff = 1_000
    while (!this.#released) {
      if (this.#paused) {
        await new Promise<void>((resolve) => {
          this.#resume = resolve
        })
        this.#resume = undefined
        continue
      }
      let messages: Message[]
      try {
        messages = await this.#receiveOnce(RECEIVE_WAIT_SECONDS)
        backoff = 1_000
      } catch (error) {
        if (this.#released || (this.#paused && isAbort(error))) continue
        this.#failed(error)
        if (isMissingQueue(error)) await this.#recreate().catch((e: unknown) => this.#failed(e))
        await this.#ctx.clock.sleep(backoff, this.#stop.signal).catch(() => {})
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS)
        continue
      }
      await this.#ingest(messages)
    }
  }

  async #ingest(messages: Message[]): Promise<void> {
    if (messages.length === 0) return
    const now = this.#ctx.clock.now()
    for (const message of messages) {
      const envelope = parseEnvelope(message)
      if (envelope?.Type === 'SubscriptionConfirmation') {
        await this.#confirm(envelope).catch((e: unknown) => this.#failed(e))
        continue
      }
      if (envelope?.Type !== 'Notification') continue
      const at = Date.parse(envelope.Timestamp ?? '')
      if (at < this.#discardBefore) continue
      this.#stats.received++
      this.#sink(toObservation(envelope, this.#decode, now))
    }
    await this.#delete(messages)
  }

  async #delete(messages: Message[]): Promise<void> {
    if (messages.length === 0) return
    try {
      await sqsClient(this.#ctx).send(
        new DeleteMessageBatchCommand({
          QueueUrl: this.#queue.url,
          Entries: messages.map((m, i) => ({ Id: String(i), ReceiptHandle: m.ReceiptHandle })),
        }),
      )
    } catch (error) {
      // They'll be delivered again after the visibility timeout, and counted as duplicates.
      this.#failed(error)
    }
  }

  /** The queue was deleted under us (another machine's sweep, by hand): make it again. */
  async #recreate(): Promise<void> {
    this.#queue = await ensureQueue(this.#ctx, this.#queue.name, this.#topicArn, this.#fifo)
    const subscription = await ensureSubscription(
      this.#ctx,
      this.#queue,
      this.#topicArn,
      this.#policy,
    )
    if (subscription.created) this.#coversFrom = this.#ctx.clock.now() + this.#ctx.warmupMs
  }

  #failed(error: unknown): void {
    this.#stats.errors++
    this.#stats.lastError = errorSummary(error)
    this.#stats.lastErrorAt = this.#ctx.clock.now()
    this.#ctx.log.debug(`tap ${this.#queue.name}: ${this.#stats.lastError}`)
  }
}

function isAbort(error: unknown): boolean {
  return (error as { name?: string })?.name === 'AbortError'
}

function parseEnvelope(message: Message): Envelope | undefined {
  try {
    const value = JSON.parse(message.Body ?? '') as Envelope
    return typeof value === 'object' && value !== null ? value : undefined
  } catch {
    return undefined
  }
}

type ClientCtx = Pick<TapHostContext, 'awsConfig' | 'account' | 'log'>

async function listTapQueues(ctx: ClientCtx, prefix: string): Promise<string[]> {
  const urls: string[] = []
  let token: string | undefined
  do {
    const out = await sqsClient(ctx).send(
      new ListQueuesCommand({ QueueNamePrefix: prefix, MaxResults: 1000, NextToken: token }),
    )
    urls.push(...(out.QueueUrls ?? []))
    token = out.NextToken
  } while (token)
  return urls
}

/** The subscription feeding a queue, checked against the topic or the subscription itself. */
async function subscriptionOf(
  ctx: ClientCtx,
  queueArn: string,
  tags: Record<string, string>,
): Promise<string | undefined> {
  const topic = tags[TAGS.topic]
  if (topic) return findSubscription(ctx, topic, queueArn).catch(() => undefined)
  const tagged = tags[TAGS.subscription]
  if (!tagged) return undefined
  try {
    const { Attributes = {} } = await snsClient(ctx).send(
      new GetSubscriptionAttributesCommand({ SubscriptionArn: tagged }),
    )
    if (Attributes.Endpoint !== queueArn) return undefined
    ownSubscriptions.add(tagged)
    return tagged
  } catch {
    return undefined
  }
}

const formatIdle = (ms: number) => {
  const minutes = Math.floor(ms / 60_000)
  return minutes >= 120 ? `${Math.floor(minutes / 60)}h` : `${minutes}m`
}

/**
 * Sweep for SNS taps (spec §11.3): tap queues idle past the threshold are unsubscribed and deleted,
 * and subscriptions whose dye-test queue is gone are removed. Only the owner's, unless told.
 */
async function sweepTaps(ctx: TapHostContext, filter: SweepFilter): Promise<SweepAction[]> {
  const actions: SweepAction[] = []
  const prefix = filter.allOwners ? 'dyetest-' : `dyetest-${filter.owner}-`
  const topics = new Set<string>()
  const now = ctx.clock.now()
  for (const url of await listTapQueues(ctx, prefix)) {
    const name = url.split('/').at(-1) ?? ''
    let tags: Record<string, string>
    try {
      tags = (await sqsClient(ctx).send(new ListQueueTagsCommand({ QueueUrl: url }))).Tags ?? {}
    } catch (error) {
      if (isMissingQueue(error)) continue
      throw error
    }
    if (tags[TAGS.managed] !== 'true') continue
    if (tags[TAGS.topic]) topics.add(tags[TAGS.topic] as string)
    if (!filter.allOwners && tags[TAGS.owner] !== filter.owner) continue
    const last = Date.parse(tags[TAGS.heartbeat] ?? tags[TAGS.created] ?? '')
    const idle = Number.isNaN(last) ? Number.POSITIVE_INFINITY : now - last
    if (idle < filter.olderThanMs) continue
    if (filter.held(name.replace(/\.fifo$/, ''))) continue
    const reason = `idle ${Number.isFinite(idle) ? formatIdle(idle) : 'unknown'}${tags[TAGS.topic] ? `, topic ${tags[TAGS.topic]?.split(':').at(-1)}` : ''}`
    if (filter.dryRun) {
      actions.push({ kind: 'tap', name, reason, status: 'would remove' })
      continue
    }
    try {
      const arn = `arn:${ctx.partition}:sqs:${ctx.environment.region}:${ctx.account}:${name}`
      const subscription = await subscriptionOf(ctx, arn, tags)
      if (subscription) {
        await snsClient(ctx).send(new UnsubscribeCommand({ SubscriptionArn: subscription }))
      }
      await sqsClient(ctx).send(new DeleteQueueCommand({ QueueUrl: url }))
      deletedQueues.set(name, ctx.clock.now())
      actions.push({ kind: 'tap', name, reason, status: 'removed' })
    } catch (error) {
      actions.push({ kind: 'tap', name, reason, status: 'failed', error: errorSummary(error) })
    }
  }

  for (const target of filter.targets) {
    if (target.service === 'sns') topics.add(target.arn ?? target.target)
  }
  for (const topic of topics) {
    actions.push(...(await sweepOrphans(ctx, filter, topic)))
  }
  return actions
}

/** Subscriptions on a topic whose endpoint is a dye-test queue that no longer exists. */
async function sweepOrphans(
  ctx: TapHostContext,
  filter: SweepFilter,
  topicArn: string,
): Promise<SweepAction[]> {
  const actions: SweepAction[] = []
  const owned = filter.allOwners ? 'dyetest-' : `dyetest-${filter.owner}-`
  let token: string | undefined
  try {
    do {
      const out = await snsClient(ctx).send(
        new ListSubscriptionsByTopicCommand({ TopicArn: topicArn, NextToken: token }),
      )
      for (const sub of out.Subscriptions ?? []) {
        const parts = (sub.Endpoint ?? '').split(':')
        const queue = parts.slice(5).join(':')
        const arn = sub.SubscriptionArn ?? ''
        if (sub.Protocol !== 'sqs' || !queue.startsWith(owned) || !arn.startsWith('arn:')) continue
        const exists = await sqsClient(ctx)
          .send(new GetQueueUrlCommand({ QueueName: queue, QueueOwnerAWSAccountId: parts[4] }))
          .then(
            () => true,
            (error: unknown) => !isMissingQueue(error),
          )
        if (exists) continue
        ownSubscriptions.add(arn)
        const reason = `queue ${queue} is gone, topic ${topicArn.split(':').at(-1)}`
        if (filter.dryRun) {
          actions.push({ kind: 'subscription', name: arn, reason, status: 'would remove' })
          continue
        }
        try {
          await snsClient(ctx).send(new UnsubscribeCommand({ SubscriptionArn: arn }))
          actions.push({ kind: 'subscription', name: arn, reason, status: 'removed' })
        } catch (error) {
          actions.push({
            kind: 'subscription',
            name: arn,
            reason,
            status: 'failed',
            error: errorSummary(error),
          })
        }
      }
      token = out.NextToken
    } while (token)
  } catch (error) {
    if (!/NotFound/.test((error as { name?: string })?.name ?? '')) {
      actions.push({
        kind: 'subscription',
        name: topicArn,
        reason: 'listing subscriptions',
        status: 'failed',
        error: errorSummary(error),
      })
    }
  }
  return actions
}

/**
 * Claims the first slot whose queue can be used, found or created. A slot whose queue name was
 * deleted in the last minute (by this process's sweep, or as SQS reports) is held while the next
 * slot is tried, then released.
 */
async function claimQueue(
  ctx: TapHostContext,
  base: string,
  topicArn: string,
  fifo: boolean,
): Promise<{ lease: SlotLease; queue: Queue }> {
  const skipped: SlotLease[] = []
  try {
    for (;;) {
      const lease = await ctx.claim(base)
      const name = `${base}-${lease.slot}${fifo ? '.fifo' : ''}`
      try {
        if (!deletedRecently(name, ctx.clock.now())) {
          return { lease, queue: await ensureQueue(ctx, name, topicArn, fifo) }
        }
      } catch (error) {
        if (!isDeletedRecently(error)) {
          await lease.release()
          throw error
        }
        deletedQueues.set(name, ctx.clock.now())
      }
      skipped.push(lease)
      if (skipped.length > MAX_SKIPPED_SLOTS) {
        throw new DyeTapError(
          `The tap queues for ${topicArn} (${base}-*) were all deleted in the last minute, and SQS won't reuse a name that soon.`,
          { hint: 'Wait a minute and try again.' },
        )
      }
      ctx.log.debug(`tap queue ${name} was deleted under a minute ago; trying the next slot`)
    }
  } finally {
    for (const lease of skipped) await lease.release()
  }
}

/** An SNS topic observed through a dye-test queue subscribed to it (spec §9.3). */
export const snsTapAdapter: TapAdapter = {
  service: 'sns',
  scheme: 'sns',
  creates: 'a dyetest-* SQS queue subscribed to the topic',
  // With createTaps off, the topic is watched through its subscribers' logs (spec §9.9).
  fallback: (ctx, target, options) => logsFallback(ctx, 'sns', target, options),
  resolve: (ctx, name) => snsAdapter.resolve(ctx, name),
  identity: identityOf,
  sweep: sweepTaps,

  async open(ctx, target, options, sink) {
    const topicArn = target.arn ?? target.target
    const policy = options.filter === 'dye-prefix' ? dyePrefixPolicy(options.correlate) : undefined
    const base = `dyetest-${ctx.owner}-${ctx.hostTag}-${hash8(identityOf(target, options))}`
    const { lease, queue } = await claimQueue(ctx, base, topicArn, target.fifo)
    const { name } = queue
    try {
      const subscription = await ensureSubscription(ctx, queue, topicArn, policy)
      const tap = new SnsTap({
        ctx,
        topicArn,
        fifo: target.fifo,
        policy,
        decode: options.decode,
        sink,
        lease,
        queue,
        subscription,
      })
      if (!queue.created) await tap.heartbeat()
      if (subscription.pending) await tap.awaitConfirmation()
      tap.start()
      ctx.log.debug(
        `tap ${name} on ${topicArn}: ${subscription.created ? 'new subscription' : 'reused'}`,
      )
      return tap
    } catch (error) {
      await lease.release()
      throw error
    }
  },
}
