// Taps (spec §9): read-only observers dye-test owns. src/core/taps hosts them, matches what they
// see and serves runs; src/aws implements the taps themselves. Nothing here imports AWS.

import type { AdapterContext, Decode, Resolved, ServiceAdapter } from '../adapters'
import type { Timestamp } from '../trace/trace'

/** A tap's options. Taps with equal service, identity and decode are shared. */
export interface TapOptions {
  /** SNS: `dye-prefix` filters the subscription to test messages (spec §9.3). */
  filter?: 'none' | 'dye-prefix'
  /** The checkpoint's correlate path. The SNS `dye-prefix` filter is built from it. */
  correlate?: string
  /** How payloads become `body` (spec §7.4). A function keeps the tap out of the broker. */
  decode?: Decode
  /**
   * Logs taps watching in another tap's place: the kind of message to unwrap each line back to
   * (spec §9.9).
   */
  unwrap?: 'sns' | 'sqs' | 'eventbridge'
  /** Log groups to watch instead when this tap falls back to logs, overriding discovery. */
  logs?: readonly string[]
}

/** A tap to open: the resolved resource and its options. Crosses the broker socket as JSON. */
export interface TapSpec {
  service: string
  target: Resolved
  options: TapOptions
}

/** Which shards a Kinesis tap reads: every shard, or the one a partition key maps to (spec §9.4). */
export type TapHint = 'all' | { partitionKey: string }

/** What a tap pushes to its host: an observation before a run claims it. JSON-safe. */
export interface TapObservation {
  /** Identifies one message, so a redelivery counts as a duplicate (spec §9.7). */
  key: string
  body: unknown
  attributes: Record<string, string>
  meta: Record<string, unknown>
  at: Timestamp
  /** Local epoch ms when the tap received it. */
  observedAt: number
  raw: unknown
}

export interface TapStats {
  /** Messages or records received, duplicates included. */
  received: number
  /** Kinesis reads refused with ProvisionedThroughputExceededException. */
  throttles: number
  /** Failed reads, other than throttles. */
  errors: number
  lastError?: string
  lastErrorAt?: number
}

/** A lease on one slot of a tap resource, held with a lock file (spec §9.3). */
export interface SlotLease {
  slot: number
  release(): Promise<void>
}

/** What tap adapters get from the host. */
export interface TapHostContext extends Omit<AdapterContext, 'signal'> {
  /** The run owner, for resource names and tags (spec §6). */
  owner: string
  /** Six base36 characters from the hostname (spec §6). */
  hostTag: string
  /** How long a new SNS subscription takes to deliver reliably (spec §9.3). */
  warmupMs: number
  /** Kinesis: one GetRecords per shard this often (spec §9.4). */
  pollIntervalMs: number
  /** CloudWatch Logs: one FilterLogEvents per log group this often (spec §9.8). */
  logsPollIntervalMs: number
  /** How often a held tap refreshes its heartbeat tag. */
  heartbeatMs: number
  /** How far before a run's start its window begins (spec §7.5). */
  leadMs: number
  /**
   * Whether taps may create resources (queues, subscriptions, rules) in this environment. Taps
   * whose adapter `creates` are refused without it (spec §1.4 R9).
   */
  createTaps: boolean
  /** Where readers that read from the past start: the lead before the earliest active run. */
  since(): number
  /** Claims the first free slot for a resource name base, e.g. `dyetest-me-abc123-1f2e3d4c`. */
  claim(base: string): Promise<SlotLease>
}

/** An open tap. Created by a TapAdapter, owned by one host. */
export interface TapHandle {
  /** When the tap's subscription or reader was created, for "tap live 3h12m". */
  readonly createdAt: number
  /**
   * The earliest local time from which the tap is sure to see a message: a new subscription's
   * creation plus warm-up, a reused one's claim, or where a reader starts.
   */
  coversFrom(): number
  /** Kinesis: start reading the shards a hint needs. */
  include?(hint: TapHint): Promise<void>
  /**
   * The values live runs are waiting for on this tap, whenever they change. A reader that can
   * filter on the service's side (CloudWatch Logs) uses them, and looks back over the runs' window
   * for values new to it. Correctness never depends on it: the host still correlates.
   */
  watch?(values: readonly string[]): void
  /** Stops reading while no run is active. Nothing is lost: queues retain and streams replay. */
  pause(): void
  resume(): void
  stats(): TapStats
  /** Stops reading. Leased resources stay for the next host. */
  release(): Promise<void>
}

/** Sweep's selection (spec §11.3). */
export interface SweepFilter {
  /** Only this owner's resources, unless `allOwners`. */
  owner: string
  allOwners: boolean
  /** Remove resources idle for at least this long. */
  olderThanMs: number
  dryRun: boolean
  /** Topics, queues or streams named by the config's flows, for orphan checks. */
  targets: readonly Resolved[]
  /** True when this machine has a live process holding the named resource. */
  held(name: string): boolean
}

export interface SweepAction {
  kind: 'tap' | 'subscription'
  /** A queue name, or a subscription ARN. */
  name: string
  /** Why it was selected, e.g. "idle 3h, topic order-events". */
  reason: string
  status: 'removed' | 'would remove' | 'kept' | 'failed'
  error?: string
}

/** A service that can be tapped (spec §15). */
export interface TapAdapter extends ServiceAdapter {
  /**
   * What opening a tap creates in the account, for taps that create resources: "an SQS queue
   * subscribed to the topic". Such taps only open where the environment allows `createTaps`
   * (spec §1.4 R9). Readers that create nothing (Kinesis) leave it unset.
   */
  readonly creates?: string
  /** Taps with equal identity share one resource and reader. */
  identity(target: Resolved, options: TapOptions): string
  /** Opens a tap that pushes every observation to `sink`. */
  open(
    ctx: TapHostContext,
    target: Resolved,
    options: TapOptions,
    sink: (observation: TapObservation) => void,
  ): Promise<TapHandle>
  sweep?(ctx: TapHostContext, filter: SweepFilter): Promise<SweepAction[]>
  /**
   * Why the resource itself is never read, for taps only ever watched through logs: an SQS queue,
   * whose messages belong to the service that consumes it (R3).
   */
  readonly logsOnly?: string
  /**
   * The logs that see the same messages, for when this tap can't open: it would create resources
   * where `createTaps` is off, or it's `logsOnly` (spec §9.9). Found with read-only calls.
   */
  fallback?(ctx: TapHostContext, target: Resolved, options: TapOptions): Promise<TapFallback>
}

/** How a tap that can't open is watched through logs instead (spec §9.9). */
export interface TapFallback {
  /** The logs tap adapter. */
  adapter: TapAdapter
  /** Log groups that see the same messages, and why each does: "subscriber of order-events". */
  routes: { target: Resolved; why: string }[]
  /** Options for the logs taps, such as what to unwrap each line back to. */
  options: TapOptions
  /** Consumers that can't be seen this way, such as an HTTPS subscriber. */
  unseen: string[]
}

/** An open tap, as a run sees it. */
export interface TapInfo {
  tapId: string
  /** e.g. `sns order-events`. */
  label: string
  createdAt: number
  coversFrom: number
  /**
   * Set when the checkpoint is watched through logs instead (spec §9.9): which ones and why, e.g.
   * `logs /aws/lambda/reserve-stock (subscriber of order-events)`.
   */
  via?: string
  /** What watching through logs can't show, for the report and the first warning. */
  caveats?: readonly string[]
}

export interface WaitQuery {
  runId: string
  tapId: string
  /** The correlate path and the value expected there. */
  path: string
  value: string
  /** Only observations after this sequence number. */
  afterSeq: number
  /** Ignore observations from before the run's window. */
  windowStart: number
  /** Local epoch ms. A host may return earlier with nothing new. */
  deadline: number
}

export interface WaitItem {
  seq: number
  observation: TapObservation
  duplicates: number
}

export interface WaitResult {
  items: WaitItem[]
  /** The sequence number to pass as `afterSeq` next time. */
  cursor: number
}

export interface DiagnoseQuery {
  tapId: string
  path: string
  value: string
  windowStart: number
  /** The run's dyes, to find at other paths (spec §9.6). */
  dyes: readonly string[]
}

/** Why a tap didn't produce a match (spec §9.6). */
export interface TapDiagnosis {
  createdAt: number
  coversFrom: number
  /** Messages seen in the window. */
  seen: number
  /** Messages in the window whose correlate value was the expected one. */
  correlated: number
  /** A dye found at other paths: usually a wrong `correlate`. */
  elsewhere: { path: string; count: number }[]
  stats: TapStats
}

/**
 * What a run needs from a tap host. The in-process host and the broker client both implement it
 * (spec §9.1, §9.2).
 */
export interface TapService {
  open(adapter: TapAdapter, spec: TapSpec): Promise<TapInfo>
  include(tapId: string, hint: TapHint): Promise<TapInfo>
  info(tapId: string): Promise<TapInfo>
  /** A run starts: readers resume, and windows start from it. */
  begin(run: { runId: string; startedAt: number }): Promise<void>
  /** Waits for observations correlated to `value` at `path`, registering them for the run. */
  wait(query: WaitQuery, signal?: AbortSignal): Promise<WaitResult>
  diagnose(query: DiagnoseQuery): Promise<TapDiagnosis>
  /** A run ends: what it registered is released, and readers pause if no run is left. */
  end(runId: string): Promise<void>
  /** Releases every tap. */
  close(): Promise<void>
}
