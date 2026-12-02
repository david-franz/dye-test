import type { HandlerExecutionContext, InitializeMiddleware, MiddlewareStack } from '@smithy/types'
import type { Logger } from '../core/log'
import { type Allowlist, allowlistFor, checkCommand, type Service } from './allowlist'

/** The parts of an SDK v3 client dye-test relies on. */
export interface SdkClient {
  // biome-ignore lint/suspicious/noExplicitAny: each client has its own input and output unions.
  middlewareStack: MiddlewareStack<any, any>
  destroy(): void
}

export interface ClientContext {
  /** The session's client config. Clients are cached per config object, so per session. */
  awsConfig: Readonly<Record<string, unknown>>
  /** The connected account, sent as `ExpectedBucketOwner` on every S3 call. */
  account: string
  log: Logger
}

export interface CommandEvent {
  service: Service
  /** Without the `Command` suffix: `PutRecord`. */
  command: string
  input: Readonly<Record<string, unknown>>
}

/**
 * Test-only: called for every command a dye-test client is about to send, after the allowlist
 * passed it. Integration tests use it to check the hard rules independently (spec §18).
 */
export const commandObservers = new Set<(event: CommandEvent) => void>()

const cache = new WeakMap<object, Map<Service, SdkClient>>()

/** What a session's clients may do, beyond the allowlists themselves. */
export interface ClientPolicy {
  /** Whether tap resources may be created (spec §1.4 R9). */
  createTaps: boolean
}

const policies = new WeakMap<object, ClientPolicy>()

/**
 * Sets the policy for the clients made from a session's config. The connector sets it for every
 * session. Without one (unit tests that build a context by hand), the full allowlists apply.
 */
export function setClientPolicy(awsConfig: object, policy: ClientPolicy): void {
  policies.set(awsConfig, policy)
}

/**
 * How long dye-test's own clients wait for a connection before giving up on it (spec §17). The SDK
 * retries a connection timeout on a new socket, so a handshake that never completes costs seconds
 * instead of hanging the run. Long polls aren't affected: this only covers connecting.
 */
export const CONNECT_TIMEOUT_MS = 5_000

/** Client config for dye-test's own SDK clients: the session's, plus the connection timeout. */
export function clientConfig(
  awsConfig: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    ...awsConfig,
    requestHandler: awsConfig.requestHandler ?? { connectionTimeout: CONNECT_TIMEOUT_MS },
  }
}

/**
 * The session's client for `service`, created on first use. Adapters get every client here, never
 * with `new`, so every call goes through the allowlist (spec §1.4).
 */
export function clientFor<C extends SdkClient>(
  ctx: ClientContext,
  service: Service,
  create: (config: Record<string, unknown>) => C,
): C {
  let clients = cache.get(ctx.awsConfig)
  if (!clients) {
    clients = new Map()
    cache.set(ctx.awsConfig, clients)
  }
  const existing = clients.get(service)
  if (existing) return existing as C
  const client = create(clientConfig(ctx.awsConfig))
  const policy = policies.get(ctx.awsConfig) ?? { createTaps: true }
  guardClient(client, service, {
    account: ctx.account,
    log: ctx.log,
    allowlist: allowlistFor(service, policy),
  })
  clients.set(service, client)
  return client
}

/**
 * Adds dye-test's middleware to a client, at the start of the `initialize` step, before any request
 * is built:
 * - the allowlist (spec §1.4);
 * - `ExpectedBucketOwner` on every S3 call (spec §4.4);
 * - with `DYE_LOG=debug`, a log line per command with its target, never its payload (spec §14).
 */
export function guardClient(
  client: SdkClient,
  service: Service,
  options: { account?: string; log?: Logger; allowlist?: Allowlist } = {},
): void {
  const middleware: InitializeMiddleware<object, object> = (next, context) => async (args) => {
    const command = commandName(context)
    let input = args.input as Record<string, unknown>
    checkCommand(service, command, input, options.allowlist)
    if (service === 's3' && options.account && input.ExpectedBucketOwner === undefined) {
      input = { ...input, ExpectedBucketOwner: options.account }
    }
    options.log?.debug(`aws ${service} ${command} ${describeTarget(input)}`.trimEnd())
    for (const observe of commandObservers) observe({ service, command, input })
    return next({ ...args, input })
  }
  client.middlewareStack.add(middleware, {
    step: 'initialize',
    name: 'dyeTestGuard',
    priority: 'high',
  })
}

function commandName(context: HandlerExecutionContext): string {
  const name = typeof context.commandName === 'string' ? context.commandName : ''
  return name.replace(/Command$/, '') || 'UnknownCommand'
}

/** The resource a command acts on, for logs: a stream, queue, topic, object or table. */
export function describeTarget(input: Readonly<Record<string, unknown>>): string {
  const pick = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : '')
  if (pick('Bucket')) return pick('Key') ? `${pick('Bucket')}/${pick('Key')}` : pick('Bucket')
  return (
    pick('StreamName') ||
    pick('StreamARN') ||
    pick('QueueUrl') ||
    pick('QueueName') ||
    pick('TopicArn') ||
    pick('TableName')
  )
}
