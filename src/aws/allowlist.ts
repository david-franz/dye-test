import { DyeGuardError } from '../core/errors'

export type Service =
  | 'sts'
  | 'kinesis'
  | 'sqs'
  | 'sns'
  | 's3'
  | 'dynamodb'
  | 'eventbridge'
  | 'logs'
  | 'lambda'

/** Checks a command's input. Returns why the call would break a hard rule, or undefined. */
export type InputRule = (input: Readonly<Record<string, unknown>>) => string | undefined

/** The commands a client may send: `true`, or a rule its input must pass. */
export type Allowlist = Readonly<Record<string, true | InputRule>>

/** What every resource dye-test creates is named (R5). */
export const PREFIX = 'dyetest-'

/** The IAM action a client command needs: `events:PutEvents` for EventBridge's PutEvents. */
export function iamAction(service: Service, command: string): string {
  return `${service === 'eventbridge' ? 'events' : service}:${command}`
}

/**
 * What dye-test's own clients may send, per service (spec §1.4). Anything else throws before a
 * request is built. Each list is the union of what that service's adapters need, so it only grows
 * when an adapter does.
 */
export const ALLOWLISTS: Readonly<Record<Service, Allowlist>> = {
  // R1: the account guard's identity check is the only STS call.
  sts: { GetCallerIdentity: true },
  // Puts, readback of the record just written (spec §7.3), and tap readers (spec §9.4).
  kinesis: {
    PutRecord: true,
    GetShardIterator: true,
    GetRecords: true,
    ListShards: true,
    DescribeStreamSummary: true,
  },
  // Sources may send to any queue. Everything else only touches dye-test's own tap queues (R3, R5).
  sqs: {
    GetQueueUrl: true,
    SendMessage: true,
    CreateQueue: (input) => ownQueueName(input) ?? managedTags(input),
    ListQueues: (input) =>
      String(input.QueueNamePrefix ?? '').startsWith(PREFIX)
        ? undefined
        : `ListQueues needs QueueNamePrefix "${PREFIX}…"`,
    GetQueueAttributes: (input) => ownQueue(input),
    ReceiveMessage: (input) => ownQueue(input),
    DeleteMessage: (input) => ownQueue(input),
    DeleteMessageBatch: (input) => ownQueue(input),
    ListQueueTags: (input) => ownQueue(input),
    TagQueue: (input) => ownQueue(input),
    DeleteQueue: (input) => ownQueue(input),
  },
  // Publishing, and subscriptions from dye-test's own queues (R4's one allowed change). Doctor
  // reads a topic's attributes to check it exists (spec §13.3).
  sns: {
    Publish: true,
    GetTopicAttributes: true,
    Subscribe: (input) =>
      input.Protocol === 'sqs' && arnResource(input.Endpoint).startsWith(PREFIX)
        ? undefined
        : "only dye-test's own queues (dyetest-*) can be subscribed",
    ConfirmSubscription: true,
    GetSubscriptionAttributes: true,
    ListSubscriptionsByTopic: true,
    // The input only names the subscription, so it must be one seen pointing at a dye-test queue.
    Unsubscribe: (input) =>
      ownSubscriptions.has(String(input.SubscriptionArn ?? ''))
        ? undefined
        : `${String(input.SubscriptionArn)} isn't a subscription dye-test has seen on one of its own queues`,
  },
  // Puts, lookups and deletes of exactly what was written (R6), and doctor's HeadBucket. Never
  // bucket configuration (R4).
  s3: { PutObject: true, HeadObject: true, GetObject: true, DeleteObject: true, HeadBucket: true },
  dynamodb: { DescribeTable: true, PutItem: true, GetItem: true, DeleteItem: true },
  // Sending events, doctor's check that a bus exists (spec §13.3), and listing a bus's rules and
  // their targets to find the logs that see its events (spec §9.9). Never bus configuration (R4).
  eventbridge: {
    PutEvents: true,
    DescribeEventBus: true,
    ListRules: true,
    ListTargetsByRule: true,
  },
  // Reading log groups, and doctor's check that one exists. Never writing logs or changing groups.
  logs: { FilterLogEvents: true, DescribeLogGroups: true },
  // Only to find a consumer's log group (spec §9.9): which function reads a queue, and where it
  // logs. Never invoking or changing a function.
  lambda: { ListEventSourceMappings: true, GetFunctionConfiguration: true },
}

/**
 * Commands that create or change resources, which only taps send. Where an environment doesn't
 * allow `createTaps`, a session's clients refuse them (R9), whatever asks.
 */
export const CREATING: Readonly<Partial<Record<Service, readonly string[]>>> = {
  sqs: ['CreateQueue', 'TagQueue'],
  sns: ['Subscribe', 'ConfirmSubscription'],
}

/** What a session's clients may send: everything, or without the creating commands (R9). */
export function allowlistFor(service: Service, policy: { createTaps: boolean }): Allowlist {
  const base = ALLOWLISTS[service]
  const creating = CREATING[service]
  if (policy.createTaps || !creating) return base
  const refuse: InputRule = () =>
    "this environment doesn't let dye-test create resources (createTaps is off, R9)"
  return { ...base, ...Object.fromEntries(creating.map((command) => [command, refuse])) }
}

/**
 * Subscription ARNs seen pointing at a `dyetest-*` queue, from `Subscribe`, `ConfirmSubscription`,
 * `GetSubscriptionAttributes` or `ListSubscriptionsByTopic`. Only these may be unsubscribed (R5).
 */
export const ownSubscriptions = new Set<string>()

function arnResource(value: unknown): string {
  return String(value ?? '')
    .split(':')
    .slice(5)
    .join(':')
}

/** R3 and R5: the queue must be one dye-test created, named `dyetest-*`. */
export const ownQueue: InputRule = (input) => {
  const url = typeof input.QueueUrl === 'string' ? input.QueueUrl : ''
  const name = url.split('/').at(-1) ?? ''
  return name.startsWith(PREFIX)
    ? undefined
    : `${name || 'the queue'} isn't a dye-test queue (dyetest-*)`
}

const ownQueueName: InputRule = (input) =>
  String(input.QueueName ?? '').startsWith(PREFIX)
    ? undefined
    : `${String(input.QueueName)} isn't named dyetest-*`

const managedTags: InputRule = (input) =>
  (input.tags as Record<string, string> | undefined)?.['dye-test:managed'] === 'true'
    ? undefined
    : 'a new queue must be tagged dye-test:managed=true'

/** Throws a DyeGuardError unless `command` is allowed for `service` with this input. */
export function checkCommand(
  service: Service,
  command: string,
  input: Readonly<Record<string, unknown>>,
  allowlist: Allowlist = ALLOWLISTS[service],
): void {
  const rule = Object.hasOwn(allowlist, command) ? allowlist[command] : undefined
  if (rule === undefined) {
    throw new DyeGuardError(
      `dye-test blocked ${service}:${command}: its ${service} client only sends ${Object.keys(allowlist).join(', ')} (hard rules, spec §1.4).`,
    )
  }
  if (rule !== true) {
    const problem = rule(input)
    if (problem) {
      throw new DyeGuardError(
        `dye-test blocked ${service}:${command}: ${problem} (hard rules, spec §1.4).`,
      )
    }
  }
}
