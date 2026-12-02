// What src/core needs from service adapters (spec §15). src/aws implements these, and core never
// imports AWS. A ref (what `kinesis.stream(...)` returns) carries its adapter, so `dye-test` only
// loads the service clients when a test imports `dye-test/aws`.

import { assertArnAllowed } from './arn'
import type { Json } from './cleanup/fixture'
import type { Logger } from './log'
import type { Matcher } from './match/matcher'
import type { EnvInfo, Vars } from './ports'
import type { TapAdapter } from './taps/types'
import type { Clock } from './time/clock'
import type { Duration } from './time/duration'
import type { Timestamp } from './trace/trace'

/** What name functions receive: `({ vars }) => \`orders-in-${vars.stage}\``. */
export interface RefContext {
  environment: EnvInfo
  vars: Vars
}

/** What key functions receive: `({ dye }) => ({ orderId: dye })`. */
export interface KeyContext extends RefContext {
  dye: string
  dyes: Readonly<Record<string, string>>
}

/** A resource name or ARN, or a function of the environment that returns one (spec §4.4). */
export type RefName = string | ((ctx: RefContext) => string)

/** A key, or a function of the run's dyes that returns one. */
export type KeyValue<K> = K | ((ctx: KeyContext) => K)

/** How a payload is turned into `Observation.body` (spec §7.4). */
export type Decode =
  | 'auto'
  | 'json'
  | 'text'
  | 'gzip-json'
  | 'base64'
  | ((bytes: Uint8Array) => unknown)

/** What a checkpoint saw (spec §7.4). */
export interface Observation {
  checkpoint: string
  /** The decoded payload: SNS message, Kinesis data, DynamoDB item, S3 content. */
  body: unknown
  /** SNS or SQS message attributes, or S3 user metadata, as name → value. */
  attributes: Record<string, string>
  /** messageId, sequenceNumber, shardId, etag, versionId, key, … */
  meta: Record<string, unknown>
  at: Timestamp
  /** Local epoch ms when dye-test saw it. */
  observedAt: number
  /** Extra deliveries of the same message. */
  duplicates: number
  /** The service's own record, for debugging. */
  raw: unknown
}

/**
 * How a checkpoint checks what it saw (spec §7.8): a subset pattern over the observation's fields,
 * e.g. `{ body: { status: 'STORED' } }`, or a function (TypeScript only).
 */
export type ObservationMatcher =
  | ((observation: Observation) => boolean)
  | { readonly [field: string]: Matcher }

/** A resource after resolution in the session's account and region (spec §4.4). */
export interface Resolved {
  service: string
  /** Short name for the trace and messages, e.g. `orders-in-dev`. */
  name: string
  /** What the service API takes: a stream name or ARN, queue URL, topic ARN, bucket or table. */
  target: string
  arn?: string
  account: string
  region: string
  /** Queues and topics whose names end in `.fifo`. */
  fifo: boolean
}

/** What adapters get from the run and the session. */
export interface AdapterContext {
  environment: EnvInfo
  vars: Vars
  /** The session's SDK client config; src/aws builds allowlisted clients from it. */
  awsConfig: Readonly<Record<string, unknown>>
  /** The account the guard confirmed. */
  account: string
  /** `aws`, `aws-cn` or `aws-us-gov`, from the caller identity's ARN. */
  partition: string
  guard: { assertArn(arn: string): void }
  log: Logger
  clock: Clock
  /** The run's signal while the test body runs; undefined during cleanup and sweep. */
  signal?: AbortSignal
}

/** Options for `run.put` (spec §7.1). Each source uses the ones that apply to it. */
export interface PutOptions {
  /** Trace id. Default: the source's name in the flow, else the resource name. */
  id?: string
  /** Kinesis. Default: the primary dye. */
  partitionKey?: string
  explicitHashKey?: string
  /** Kinesis: read the record back for an AWS timestamp. Default true. */
  readback?: boolean
  /** SNS and SQS message attributes. */
  attributes?: Record<string, string>
  subject?: string
  /** FIFO queues and topics. Default: the primary dye. */
  groupId?: string
  /** FIFO queues and topics. Default: a random UUID. */
  dedupId?: string
  /** SQS standard queues. */
  delay?: Duration
  /** EventBridge: the event's `source` and `detail-type`, which the bus's rules match on. */
  source?: string
  detailType?: string
  /** EventBridge: the event's `resources`, ARNs. */
  resources?: string[]
  /** S3. Default: the bucket's `key`, if it has one. */
  key?: string
  contentType?: string
  metadata?: Record<string, string>
  /** Delete what was written at the end of the run, where the service allows it. Default true. */
  cleanup?: boolean
  /** Add the dye-test-run marker. Default: config `marker`, else true. */
  marker?: boolean
}

/** Options for `run.reach` (spec §7.1, §7.5). */
export interface ReachOptions {
  /** Trace id. Default: the checkpoint's name in the flow, else the resource name. */
  id?: string
  /** Taps: override the checkpoint's `correlate` path. */
  correlate?: string
  /** Taps: the expected value at `correlate`. Default: the primary dye. */
  equals?: string | number
  match?: ObservationMatcher
  /** Taps: distinct observations required. Default 1. */
  count?: number
  /** Lookups: override the checkpoint's key (DynamoDB key object, S3 object key). */
  key?: Record<string, unknown> | string
  within?: Duration
  /** Lookups: a fixed poll interval (spec §7.7). */
  interval?: Duration
  /** Kinesis taps: read only the shard this key maps to (spec §9.4). */
  partitionKey?: string
}

/** Options for `run.never` (spec §7.6): the same as `reach`, without `count`, and `within` required. */
export interface NeverOptions extends Omit<ReachOptions, 'count' | 'within'> {
  within: Duration
}

/** What `run.put` returns. */
export interface PutResult {
  /** The trace entry's id. */
  id: string
  /** When the data arrived: an AWS timestamp where the service gives one, else local. */
  at: Timestamp
  meta: Record<string, unknown>
}

/** A command that undoes a put, kept in the ledger so sweep can replay it (spec §11.2). */
export interface CleanupDescriptor {
  service: string
  command: string
  input: Json
}

export interface PutInput {
  payload: unknown
  options: PutOptions
  /** The marker value (the run id), or false when the marker is off. */
  marker: string | false
  /** The primary dye, the default for partition keys and FIFO group ids. */
  dye: string
}

/** A local time for a request: its midpoint, give or take half its duration (spec §10). */
export function requestMidpoint(startedMs: number, endedMs: number): Timestamp {
  return {
    ms: Math.round((startedMs + endedMs) / 2),
    clock: 'local',
    precisionMs: Math.ceil((endedMs - startedMs) / 2),
    source: 'request midpoint',
  }
}

/**
 * A remote time known only to the whole second, truncated (S3 `LastModified`, epoch seconds): the
 * event happened somewhere in the following second, so it's recorded as that second's midpoint,
 * ±500 ms. Using the truncated value itself would put it up to a second too early (spec §10).
 */
export function wholeSecond(secondStartMs: number, source: string): Timestamp {
  return { ms: secondStartMs + 500, clock: 'aws', precisionMs: 500, source }
}

export interface PutOutcome {
  /** An AWS-assigned time, or the adapter's own measurement. Default: the request's midpoint. */
  at?: Timestamp
  meta: Record<string, unknown>
  cleanup?: CleanupDescriptor
}

export interface LookupQuery {
  /** The evaluated key: a DynamoDB key object, or an S3 object key. */
  key: unknown
  /** Fetch the content too (S3), because `match` needs the body. */
  withBody: boolean
  decode?: Decode
  /** DynamoDB: path to an item attribute holding the time the item was written. */
  timestampFrom?: string
}

export type LookupResult =
  | {
      found: true
      /** Without `at`, the run uses when it saw it, give or take the poll interval (spec §10). */
      observation: Omit<Observation, 'checkpoint' | 'observedAt' | 'duplicates' | 'at'> & {
        at?: Timestamp
      }
    }
  /** `state` describes what was there instead, for diagnostics. */
  | { found: false; state?: string }

/** Resolution is shared by every role a service plays. */
export interface ServiceAdapter {
  readonly service: string
  /** URI scheme for YAML targets and `dye tail`: `kinesis`, `sqs`, … */
  readonly scheme: string
  resolve(ctx: AdapterContext, name: string): Promise<Resolved>
}

export interface SourceAdapter extends ServiceAdapter {
  put(ctx: AdapterContext, target: Resolved, input: PutInput): Promise<PutOutcome>
  /** Runs a cleanup descriptor this adapter produced. Also used by sweep. */
  cleanup?(ctx: AdapterContext, descriptor: CleanupDescriptor): Promise<void>
}

export interface LookupAdapter extends ServiceAdapter {
  lookup(ctx: AdapterContext, target: Resolved, query: LookupQuery): Promise<LookupResult>
}

/** Options every checkpoint takes. */
export interface CheckpointOptions {
  match?: ObservationMatcher
  decode?: Decode
  /** The upstream checkpoint, for trace deltas (spec §10). */
  after?: string
}

/** A checkpoint polled by key (spec §9.5). */
export interface LookupCheckpoint {
  kind: 'lookup'
  adapter: LookupAdapter
  key: KeyValue<unknown>
  options: CheckpointOptions & { timestampFrom?: string }
}

/** A checkpoint observed by a tap (spec §9). */
export interface TapCheckpoint {
  kind: 'tap'
  adapter: TapAdapter
  correlate: string
  options: CheckpointOptions & {
    /** Kinesis: the shard hint, a key or a function of the dyes. */
    partitionKey?: KeyValue<string>
    /** SNS: filter the subscription to test messages (spec §9.3). */
    filter?: 'none' | 'dye-prefix'
    /** Log groups to watch it through when its own tap can't open, overriding discovery. */
    logs?: readonly string[]
  }
}

const REF = Symbol.for('dye-test.ref')

interface RefBase {
  readonly [REF]: true
  readonly service: string
  readonly name: RefName
  readonly adapter: ServiceAdapter
}

/** Somewhere `run.put` can inject data. */
export interface SourceRef extends RefBase {
  readonly source: SourceAdapter
  /** Default S3 key for puts. */
  readonly key?: KeyValue<string> | undefined
}

/** Somewhere `run.reach` can check the dye arrived. */
export interface CheckpointRef extends RefBase {
  readonly checkpoint: LookupCheckpoint | TapCheckpoint
}

/** Builds a frozen ref. Used by the factories in `dye-test/aws`. */
export function defineRef<R extends { service: string; name: RefName; adapter: ServiceAdapter }>(
  ref: R,
): Readonly<R> & { readonly [REF]: true } {
  return Object.freeze({ ...ref, [REF]: true as const })
}

export function isSourceRef(value: unknown): value is SourceRef {
  return isRef(value) && typeof (value as SourceRef).source === 'object'
}

export function isCheckpointRef(value: unknown): value is CheckpointRef {
  return isRef(value) && typeof (value as CheckpointRef).checkpoint === 'object'
}

function isRef(value: unknown): boolean {
  return typeof value === 'object' && value !== null && (value as RefBase)[REF] === true
}

/** What adapters need from the session, shared by every run in it. */
export interface AdapterSession {
  account: string
  partition: string
  /** Accounts ARNs may name: `allowedAccounts` for real AWS, the emulator's account otherwise. */
  allowedAccounts: readonly string[]
  /** Resolutions by `<service>|<name>`, so runs share them. */
  resolved: Map<string, Promise<Resolved>>
}

/** Builds the context adapters get, for a run or for sweep's replay of a dead run's cleanups. */
export function createAdapterContext(input: {
  environment: EnvInfo
  vars: Vars
  awsConfig: Readonly<Record<string, unknown>>
  session: AdapterSession
  log: Logger
  clock: Clock
  signal?: AbortSignal | undefined
}): AdapterContext {
  const { session } = input
  return {
    environment: input.environment,
    vars: input.vars,
    awsConfig: input.awsConfig,
    account: session.account,
    partition: session.partition,
    guard: { assertArn: (arn) => assertArnAllowed(arn, session.allowedAccounts) },
    log: input.log,
    clock: input.clock,
    ...(input.signal ? { signal: input.signal } : {}),
  }
}
