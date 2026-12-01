import { gzipSync } from 'node:zlib'
import {
  ConfirmSubscriptionCommand,
  ListSubscriptionsByTopicCommand,
  SNSClient,
  SubscribeCommand,
} from '@aws-sdk/client-sns'
import {
  CreateQueueCommand,
  DeleteMessageBatchCommand,
  GetQueueUrlCommand,
  ListQueueTagsCommand,
  ReceiveMessageCommand,
  SQSClient,
  TagQueueCommand,
} from '@aws-sdk/client-sqs'
import { mockClient } from 'aws-sdk-client-mock'
import { afterEach, describe, expect, it } from 'vitest'
import { ownSubscriptions } from '../../../src/aws/allowlist'
import { dyePrefixPolicy, snsTapAdapter, TAGS, toObservation } from '../../../src/aws/sns/tap'
import type { Resolved } from '../../../src/core/adapters'
import { DyeConfigError, DyeTapError } from '../../../src/core/errors'
import { hash8 } from '../../../src/core/taps/paths'
import type { TapHandle, TapHostContext, TapObservation } from '../../../src/core/taps/types'
import { FakeClock } from '../../helpers/fake-clock'
import { hostContext } from '../../helpers/fake-tap'

const TOPIC = 'arn:aws:sns:us-east-1:111111111111:order-events'
const URL = (name: string) => `https://sqs.us-east-1.amazonaws.com/111111111111/${name}`

const sqs = mockClient(SQSClient)
const sns = mockClient(SNSClient)
const open: TapHandle[] = []
afterEach(async () => {
  for (const tap of open.splice(0)) await tap.release()
  sqs.reset()
  sns.reset()
})

const topic = (fifo = false): Resolved => ({
  service: 'sns',
  name: fifo ? 'order-events.fifo' : 'order-events',
  target: fifo ? `${TOPIC}.fifo` : TOPIC,
  arn: fifo ? `${TOPIC}.fifo` : TOPIC,
  account: '111111111111',
  region: 'us-east-1',
  fifo,
})

function context(clock = new FakeClock()) {
  const released: number[] = []
  const ctx: TapHostContext = {
    ...hostContext(clock),
    since: () => clock.now() - 5_000,
    claim: async () => ({ slot: 0, release: async () => void released.push(0) }),
  }
  return { ctx, clock, released }
}

/** ReceiveMessage answers with these batches, then empty ones, a little apart in real time. */
function receives(...batches: unknown[][]) {
  sqs.on(ReceiveMessageCommand).callsFake(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5))
    return { Messages: batches.shift() ?? [] }
  })
}

const envelope = (body: unknown, extra: Record<string, unknown> = {}) => ({
  ReceiptHandle: `rh-${Math.random()}`,
  Body: JSON.stringify({
    Type: 'Notification',
    MessageId: 'm1',
    TopicArn: TOPIC,
    Message: typeof body === 'string' ? body : JSON.stringify(body),
    Timestamp: '2026-12-01T00:00:01.234Z',
    MessageAttributes: { 'dye-test-run': { Type: 'String', Value: 'run-1' } },
    ...extra,
  }),
})

function newQueue() {
  sqs
    .on(GetQueueUrlCommand)
    .rejects(Object.assign(new Error('no queue'), { name: 'QueueDoesNotExist' }))
  sqs.on(CreateQueueCommand).callsFake(async (input) => ({ QueueUrl: URL(input.QueueName) }))
  sns.on(ListSubscriptionsByTopicCommand).resolves({ Subscriptions: [] })
  sns.on(SubscribeCommand).resolves({ SubscriptionArn: `${TOPIC}:sub-1` })
  sqs.on(TagQueueCommand).resolves({})
  sqs.on(DeleteMessageBatchCommand).resolves({})
}

async function openTap(ctx: TapHostContext, target: Resolved, options = {}) {
  const seen: TapObservation[] = []
  const tap = await snsTapAdapter.open(ctx, target, options, (o) => seen.push(o))
  open.push(tap)
  return { tap, seen }
}

describe('SNS tap: a new queue', () => {
  it('creates a tagged, encrypted queue only the topic can send to, and subscribes it', async () => {
    const { ctx, clock } = context()
    newQueue()
    receives()
    const { tap } = await openTap(ctx, topic())
    const name = `dyetest-tester-abc123-${hash8(`${TOPIC}|none`)}-0`
    const created = sqs.commandCalls(CreateQueueCommand)[0]?.args[0].input
    expect(created?.QueueName).toBe(name)
    expect(created?.Attributes).toMatchObject({
      MessageRetentionPeriod: '300',
      VisibilityTimeout: '30',
      SqsManagedSseEnabled: 'true',
    })
    expect(JSON.parse(created?.Attributes?.Policy ?? '')).toEqual({
      Version: '2012-10-17',
      Statement: [
        {
          Sid: 'dye-test-tap',
          Effect: 'Allow',
          Principal: { Service: 'sns.amazonaws.com' },
          Action: 'sqs:SendMessage',
          Resource: `arn:aws:sqs:us-east-1:111111111111:${name}`,
          Condition: { ArnEquals: { 'aws:SourceArn': TOPIC } },
        },
      ],
    })
    expect(created?.tags).toMatchObject({
      [TAGS.managed]: 'true',
      [TAGS.owner]: 'tester',
      [TAGS.host]: 'abc123',
      [TAGS.topic]: TOPIC,
    })
    expect(sns.commandCalls(SubscribeCommand)[0]?.args[0].input).toEqual({
      TopicArn: TOPIC,
      Protocol: 'sqs',
      Endpoint: `arn:aws:sqs:us-east-1:111111111111:${name}`,
      ReturnSubscriptionArn: true,
      Attributes: { RawMessageDelivery: 'false' },
    })
    expect(sqs.commandCalls(TagQueueCommand)[0]?.args[0].input.Tags).toEqual({
      [TAGS.subscription]: `${TOPIC}:sub-1`,
    })
    expect(ownSubscriptions.has(`${TOPIC}:sub-1`)).toBe(true)
    expect(tap.createdAt).toBe(clock.now())
    expect(tap.coversFrom()).toBe(clock.now() + 10_000)
  })

  it('filters on the dye prefix when asked, and uses a FIFO queue for a FIFO topic', async () => {
    const { ctx } = context()
    newQueue()
    receives()
    await openTap(ctx, topic(true), { filter: 'dye-prefix', correlate: '$.body.order.id' })
    const created = sqs.commandCalls(CreateQueueCommand)[0]?.args[0].input
    expect(created?.QueueName).toMatch(/^dyetest-tester-abc123-[0-9a-f]{8}-0\.fifo$/)
    expect(created?.Attributes?.FifoQueue).toBe('true')
    expect(sns.commandCalls(SubscribeCommand)[0]?.args[0].input.Attributes).toEqual({
      RawMessageDelivery: 'false',
      FilterPolicy: '{"order":{"id":[{"prefix":"dye-"}]}}',
      FilterPolicyScope: 'MessageBody',
    })
  })

  it('builds prefix filters only from plain body paths', () => {
    expect(dyePrefixPolicy('$.body.orderId')).toEqual({ orderId: [{ prefix: 'dye-' }] })
    expect(() => dyePrefixPolicy('$.attributes.id')).toThrow(DyeConfigError)
    expect(() => dyePrefixPolicy('$.body.items[0].id')).toThrow('needs correlate to be a plain')
  })
})

describe('SNS tap: a reused queue', () => {
  it('keeps the queue and subscription, is live at once, and refreshes the heartbeat', async () => {
    const { ctx, clock } = context()
    const name = `dyetest-tester-abc123-${hash8(`${TOPIC}|none`)}-0`
    sqs.on(GetQueueUrlCommand).resolves({ QueueUrl: URL(name) })
    sqs.on(ListQueueTagsCommand).resolves({
      Tags: {
        [TAGS.managed]: 'true',
        [TAGS.created]: '2026-11-30T00:00:00.000Z',
        [TAGS.subscription]: `${TOPIC}:sub-9`,
      },
    })
    sns.on(ListSubscriptionsByTopicCommand).resolves({
      Subscriptions: [
        {
          SubscriptionArn: `${TOPIC}:sub-9`,
          Endpoint: `arn:aws:sqs:us-east-1:111111111111:${name}`,
          Protocol: 'sqs',
        },
      ],
    })
    sqs.on(TagQueueCommand).resolves({})
    receives()
    const { tap } = await openTap(ctx, topic())
    expect(sqs.commandCalls(CreateQueueCommand)).toHaveLength(0)
    expect(sns.commandCalls(SubscribeCommand)).toHaveLength(0)
    expect(tap.createdAt).toBe(Date.parse('2026-11-30T00:00:00.000Z'))
    expect(tap.coversFrom()).toBe(clock.now() - 5_000)
    expect(Object.keys(sqs.commandCalls(TagQueueCommand)[0]?.args[0].input.Tags ?? {})).toEqual([
      TAGS.heartbeat,
    ])
  })

  it("refuses a dyetest-* queue that isn't tagged as dye-test's", async () => {
    const { ctx, released } = context()
    sqs.on(GetQueueUrlCommand).resolves({ QueueUrl: URL('dyetest-x') })
    sqs.on(ListQueueTagsCommand).resolves({ Tags: {} })
    const error = (await openTap(ctx, topic()).catch((e: unknown) => e)) as Error
    expect(error).toBeInstanceOf(DyeTapError)
    expect(error.message).toContain("isn't tagged dye-test:managed=true")
    expect(released).toEqual([0])
  })
})

describe('SNS tap: receiving', () => {
  it('decodes envelopes, deletes them, and discards messages from before the claim', async () => {
    const clock = new FakeClock(Date.parse('2026-12-01T00:00:00.000Z'))
    const { ctx } = context(clock)
    newQueue()
    const old = envelope(
      { orderId: 'old' },
      { MessageId: 'm0', Timestamp: '2026-11-30T23:59:50.000Z' },
    )
    const fresh = envelope({ orderId: 'dye-1' })
    receives([old, fresh, { ReceiptHandle: 'junk', Body: 'not json' }])
    const { seen } = await openTap(ctx, topic())
    await expect.poll(() => seen.length).toBe(1)
    expect(seen[0]).toMatchObject({
      key: 'm1',
      body: { orderId: 'dye-1' },
      attributes: { 'dye-test-run': 'run-1' },
      meta: { messageId: 'm1', topicArn: TOPIC },
      at: { ms: Date.parse('2026-12-01T00:00:01.234Z'), clock: 'aws', precisionMs: 1 },
    })
    await expect.poll(() => sqs.commandCalls(DeleteMessageBatchCommand).length).toBe(1)
    expect(sqs.commandCalls(DeleteMessageBatchCommand)[0]?.args[0].input.Entries).toHaveLength(3)
  })

  it('confirms a pending subscription from its confirmation message', async () => {
    const { ctx, clock } = context()
    newQueue()
    sns.on(SubscribeCommand).resolves({ SubscriptionArn: 'pending confirmation' })
    sns.on(ConfirmSubscriptionCommand).resolves({ SubscriptionArn: `${TOPIC}:sub-2` })
    receives([
      {
        ReceiptHandle: 'rh',
        Body: JSON.stringify({ Type: 'SubscriptionConfirmation', Token: 'tok', TopicArn: TOPIC }),
      },
    ])
    const { tap } = await openTap(ctx, topic())
    expect(sns.commandCalls(ConfirmSubscriptionCommand)[0]?.args[0].input).toEqual({
      TopicArn: TOPIC,
      Token: 'tok',
    })
    expect(ownSubscriptions.has(`${TOPIC}:sub-2`)).toBe(true)
    expect(tap.coversFrom()).toBe(clock.now() + 10_000)
  })

  it('counts read errors, with the last one', async () => {
    const { ctx } = context()
    newQueue()
    sqs
      .on(ReceiveMessageCommand)
      .rejects(Object.assign(new Error('denied'), { name: 'AccessDenied' }))
    const { tap } = await openTap(ctx, topic())
    await expect.poll(() => tap.stats().errors).toBeGreaterThan(0)
    expect(tap.stats().lastError).toBe('denied')
  })
})

describe('SNS observations', () => {
  it('decode the message as asked, keeping the text when it cannot be', () => {
    const base = { MessageId: 'm', Timestamp: '2026-12-01T00:00:00.000Z' }
    expect(toObservation({ ...base, Message: 'plain' }, undefined, 0).body).toBe('plain')
    const zipped = gzipSync(Buffer.from('{"z":1}')).toString('base64')
    expect(toObservation({ ...base, Message: zipped }, 'gzip-json', 0).body).toEqual({ z: 1 })
    const bad = toObservation({ ...base, Message: 'nope' }, 'json', 0)
    expect(bad).toMatchObject({ body: 'nope', meta: { decode: "its content isn't JSON" } })
  })
})
