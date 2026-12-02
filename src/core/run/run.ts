import { createHttpClient, type HttpClient, type HttpClientInit } from '../../http/client'
import { createRunFetch, type FetchApi } from '../../http/fetch'
import type {
  AdapterContext,
  AdapterSession,
  CheckpointRef,
  KeyContext,
  KeyValue,
  LookupCheckpoint,
  LookupQuery,
  NeverOptions,
  Observation,
  PutOptions,
  PutResult,
  ReachOptions,
  Resolved,
  SourceRef,
  TapCheckpoint,
} from '../adapters'
import { createAdapterContext, isCheckpointRef, isSourceRef, requestMidpoint } from '../adapters'
import type { Fixture, FixtureContext, Json } from '../cleanup/fixture'
import { LocalLedger } from '../cleanup/ledger'
import { CleanupRegistry } from '../cleanup/registry'
import { DEFAULTS } from '../defaults'
import {
  appendToMessage,
  DyeAssertionError,
  DyeCleanupError,
  DyeConfigError,
  DyeError,
  DyeTapError,
  DyeTimeoutError,
  errorSummary,
} from '../errors'
import type { CheckpointMap, Flow, NoRefs, SourceMap } from '../flow'
import { createLogger, type Logger } from '../log'
import { show } from '../match/matcher'
import type { EnvInfo, SharedLedgerStore, Vars } from '../ports'
import { CONTAINS, normalizeCorrelate } from '../taps/buffer'
import {
  collectMatches,
  describeMiss,
  ensureCovered,
  mismatch,
  type TapRunState,
} from '../taps/observe'
import type { TapInfo, TapService } from '../taps/types'
import { type Clock, systemClock } from '../time/clock'
import { type Duration, formatDuration, parseDuration } from '../time/duration'
import { type CleanupOutcome, colorEnabled, formatRun, type RunSummary } from '../trace/format'
import { type Timestamp, Trace, type TraceEntry } from '../trace/trace'
import { describeExchange, ExchangeRecorder, type HttpExchange } from './exchanges'
import { createRunId, type DyeSpec, defaultOwner, generateDye, sanitizeOwner } from './ids'
import { PollTimeout, poll } from './poll'

export interface EventuallyOptions {
  within?: Duration
  /** Set: a fixed wait, no backoff. Unset: back off from 500 ms to 5 s (spec §7.7). */
  interval?: Duration
}

/**
 * The object a test receives (spec §7.1). With a flow, `put` and `reach` take the flow's source and
 * checkpoint names; without one, they take source and checkpoint objects from `dye-test/aws`.
 */
export interface Run<S extends SourceMap = NoRefs, C extends CheckpointMap = NoRefs> {
  readonly id: string
  readonly short: string
  readonly name: string
  /** The primary dye. */
  readonly dye: string
  readonly dyes: Readonly<Record<string, string>>
  /** Creates a named dye, or returns the one already created under that name. */
  uid(name: string, spec?: DyeSpec): string
  /**
   * Creates a fixture for this run and registers its delete for cleanup (spec §11). `id` names its
   * trace entry; the default is the fixture's name.
   */
  fixture<P, D>(fixture: Fixture<P, D>, params?: P, options?: FixtureOptions): Promise<D>
  /**
   * Injects `payload` into a source (spec §7.3). What dye-test wrote to S3 or DynamoDB is deleted at
   * the end of the run, unless `cleanup: false`.
   */
  put(
    source: (keyof S & string) | SourceRef,
    payload: unknown,
    options?: PutOptions,
  ): Promise<PutResult>
  /**
   * Opens a tap and waits until it's live (spec §7.5). Flow taps open by themselves; ad-hoc tap
   * checkpoints need this before the fixture or put that produces their message.
   */
  tap(checkpoint: (keyof C & string) | CheckpointRef): Promise<void>
  /** Waits until the dye reaches a checkpoint, and returns what was seen there (spec §7.5). */
  reach(
    checkpoint: (keyof C & string) | CheckpointRef,
    options?: ReachOptions & { count?: undefined },
  ): Promise<Observation>
  /** With `count`, waits for that many distinct observations and returns them all. */
  reach(
    checkpoint: (keyof C & string) | CheckpointRef,
    options: ReachOptions & { count: number },
  ): Promise<Observation[]>
  /**
   * Passes if nothing matching reaches the checkpoint within `within` (spec §7.6). Pair it with a
   * `reach` on something that should arrive, to prove the observation path works.
   */
  never(checkpoint: (keyof C & string) | CheckpointRef, options: NeverOptions): Promise<void>
  step<T>(label: string, fn: () => Promise<T> | T): Promise<T>
  /** Waits. `id` names the trace entry (default `sleep`). */
  sleep(duration: Duration, options?: { id?: string }): Promise<void>
  eventually<T>(
    label: string,
    fn: (attempt: number) => Promise<T> | T,
    options?: EventuallyOptions,
  ): Promise<T>
  /** Runs `fn` at teardown, last in first out, even if the test fails or times out. */
  onCleanup(fn: (ctx: FixtureContext) => unknown, label?: string): void
  readonly environment: EnvInfo
  readonly vars: Vars
  /** Clients for the APIs in config (`apis`). */
  readonly api: Readonly<Record<string, HttpClient>>
  /** HTTP with absolute URLs. */
  readonly http: HttpClient
  /**
   * A standard fetch for generated API clients: requests to a configured API get its headers and
   * signing, plus the marker, and are recorded for traces (spec §7.9).
   */
  readonly fetch: typeof fetch
  /** Config for any AWS SDK v3 client: `new XClient(run.aws.config)`. */
  readonly aws: { readonly config: Readonly<Record<string, unknown>> }
  readonly trace: Trace
  /** Aborted when the run times out. */
  readonly signal: AbortSignal
}

export interface FixtureOptions {
  /** The trace id. Default: the fixture's name. */
  id?: string
}

/** An API client's settings, before the run adds its marker, signal and recorder. */
export type ApiClientSpec = Omit<HttpClientInit, 'marker' | 'signal' | 'recorder'>

/** What a checkpoint saw, kept for the JSON report (spec §14). */
export interface ReportObservation {
  checkpoint: string
  /** `matched`: what reach returned. `near-miss`: correlated, but failed match. `seen`: broke a never. */
  kind: 'matched' | 'near-miss' | 'seen'
  at: Timestamp
  body?: unknown
  attributes?: Readonly<Record<string, string>>
  meta: Readonly<Record<string, unknown>>
  /** Why a near miss didn't match. */
  problem?: string
}

/** Near misses kept per checkpoint: enough to diagnose, not the whole topic. */
const NEAR_MISSES_KEPT = 5

export interface RunReport extends RunSummary {
  runId: string
  exchanges: readonly HttpExchange[]
  observations: readonly ReportObservation[]
  /** Things worth knowing that didn't fail the run, such as a latency `warnOver` (spec §8.5). */
  warnings: readonly string[]
  error?: { name: string; message: string }
}

const REPORT = Symbol.for('dye-test.report')

/** The report of the run that threw `error`, if `dye.run` threw it (the CLI's reporters use it). */
export function reportOf(error: unknown): RunReport | undefined {
  return error !== null && typeof error === 'object'
    ? ((error as Record<symbol, unknown>)[REPORT] as RunReport | undefined)
    : undefined
}

function attachReport(error: Error, report: RunReport): Error {
  try {
    Object.defineProperty(error, REPORT, { value: report, enumerable: false, configurable: true })
  } catch {
    // A frozen error keeps its message and trace; only the CLI's report loses detail.
  }
  return error
}

/**
 * What the YAML interpreter needs from a run beyond the public API. Not exported from the package.
 */
export interface RunInternals {
  /**
   * Creates something to clean up, like `run.fixture`, but with its own ledger entry: YAML's inline
   * fixtures record their interpolated delete request as an `http` entry (spec §8.3).
   */
  create<D>(spec: {
    id: string
    label: string
    create: () => Promise<D>
    ledger?: (data: D) => { kind: 'fixture' | 'http'; name: string; data: Json }
    delete?: (data: D) => Promise<void>
  }): Promise<D>
  /** Adds a warning to the run's report and log. */
  warn(message: string): void
  /** The run's adapter context, for the account guard. */
  adapterContext(): AdapterContext
}

const INTERNALS = Symbol.for('dye-test.run-internals')

export function runInternals(run: Run<SourceMap, CheckpointMap> | Run): RunInternals {
  const internals = (run as unknown as Record<symbol, () => RunInternals>)[INTERNALS]
  if (!internals) throw new DyeConfigError('This run was not created by dye-test.')
  return internals.call(run)
}

export interface RunResult<T> {
  value: T
  trace: Trace
  report: RunReport
}

/** Everything a run needs that isn't the test body. Built by `dye.run` from config. */
export interface RunInit {
  name: string
  owner?: string
  environment?: EnvInfo
  vars?: Vars
  apis?: Record<string, ApiClientSpec>
  awsConfig?: Record<string, unknown>
  /** Lets `put` and `reach` take the flow's names. */
  flow?: Flow
  /** Identity, ARN guard and resolution cache, shared by the session's runs. */
  adapterSession?: AdapterSession
  /** Add the dye-test-run marker to requests (spec §7.3). Default true. */
  marker?: boolean
  timeout?: Duration
  /** Named dyes; the first is the primary. Default: one dye in the default format. */
  dyes?: Record<string, DyeSpec>
  /** Format for dyes without their own spec. */
  dyeSpec?: DyeSpec
  within?: Duration
  /** Where to write the ledger. Without it, nothing survives a crash (unit tests). */
  ledgerDir?: string
  /** Where the ledger is also copied, for config `ledger.s3` (spec §11.2). */
  sharedLedger?: SharedLedgerStore
  /** Fail a passing test when cleanup fails, or just warn (default). */
  cleanupFailures?: 'warn' | 'fail'
  /** The whole cleanup's time budget. Default 2m; each entry also has 30s. */
  cleanupTimeout?: Duration
  /** Print the trace for passing runs too (spec §14). Failures always carry it. */
  printTrace?: 'always' | 'failures'
  /** Aborts the run from outside, as the CLI does on Ctrl-C. Cleanup still runs (spec §11.1). */
  signal?: AbortSignal
  /** Hosts the run's taps (spec §9). Without it, tap checkpoints can't be used. */
  taps?: TapService
  /** How far before the run's start its tap window begins. Default 5s (spec §7.5). */
  tapLead?: Duration
  log?: Logger
  clock?: Clock
  print?: (text: string) => void
}

class RunContext implements Run {
  readonly id: string
  readonly short: string
  readonly name: string
  readonly trace: Trace
  readonly http: HttpClient
  readonly api: Readonly<Record<string, HttpClient>>
  readonly fetch: typeof fetch
  readonly aws: { readonly config: Readonly<Record<string, unknown>> }
  readonly environment: EnvInfo
  readonly vars: Vars
  readonly cleanup = new CleanupRegistry()
  readonly recorder = new ExchangeRecorder()
  readonly log: Logger
  readonly ledger: LocalLedger | undefined
  readonly #abort = new AbortController()
  readonly #dyes: Record<string, string> = {}
  readonly #fixtures: Record<string, unknown> = {}
  readonly #primary: string
  readonly #clock: Clock
  readonly #dyeSpec: DyeSpec | undefined
  readonly #withinMs: number
  readonly #flow: Flow | undefined
  readonly #adapters: AdapterSession
  readonly #marker: boolean
  readonly #taps: TapService | undefined
  readonly #leadMs: number
  readonly startedAt: number
  #firstActionAt: number | undefined
  #tapState: TapRunState | undefined
  #phase: 'body' | 'cleanup' = 'body'
  readonly warnings: string[] = []
  readonly observed: ReportObservation[] = []

  constructor(init: RunInit, clock: Clock) {
    const owner = sanitizeOwner(init.owner ?? defaultOwner())
    const { id, short } = createRunId(owner)
    this.id = id
    this.short = short
    this.name = init.name
    this.#clock = clock
    this.startedAt = clock.now()
    this.#taps = init.taps
    this.#leadMs =
      init.tapLead !== undefined ? parseDuration(init.tapLead, 'tapLead') : DEFAULTS.taps.leadMs
    this.#dyeSpec = init.dyeSpec
    this.#withinMs =
      init.within !== undefined ? parseDuration(init.within, 'within') : DEFAULTS.withinMs
    this.trace = new Trace(clock)
    this.log = init.log ?? createLogger()
    this.environment = init.environment ?? {
      name: 'none',
      region: '',
      accountId: '',
      localstack: false,
    }
    this.vars = init.vars ?? {}
    this.aws = { config: init.awsConfig ?? {} }
    this.#flow = init.flow
    this.#marker = init.marker !== false
    this.#adapters = init.adapterSession ?? {
      account: this.environment.accountId,
      partition: 'aws',
      allowedAccounts: this.environment.accountId ? [this.environment.accountId] : [],
      resolved: new Map(),
    }
    const shared = init.sharedLedger
    this.ledger = init.ledgerDir
      ? new LocalLedger(
          init.ledgerDir,
          { runId: id, owner, environment: this.environment.name },
          shared
            ? {
                store: shared,
                onError: (error) =>
                  this.log.warn(
                    `couldn't copy the ledger to ${shared.location}, so only this machine can sweep this run: ${errorSummary(error)}`,
                  ),
              }
            : undefined,
        )
      : undefined

    const bound: Pick<HttpClientInit, 'marker' | 'signal' | 'recorder'> = {
      marker: init.marker === false ? false : id,
      // During cleanup, requests run even if the body was aborted by the run timeout.
      signal: () => (this.#phase === 'body' ? this.#abort.signal : undefined),
      recorder: this.recorder,
    }
    this.http = createHttpClient(bound)
    this.api = Object.fromEntries(
      Object.entries(init.apis ?? {}).map(([name, spec]) => [
        name,
        createHttpClient({ ...spec, ...bound }),
      ]),
    )
    const fetchApis: Record<string, FetchApi> = {}
    for (const [name, spec] of Object.entries(init.apis ?? {})) {
      if (spec.baseUrl) fetchApis[name] = { ...spec, baseUrl: spec.baseUrl }
    }
    this.fetch = createRunFetch({ ...bound, apis: fetchApis })

    const declared = Object.entries(init.dyes ?? {})
    if (declared.length === 0) {
      this.#primary = generateDye(undefined, init.dyeSpec)
      this.#dyes.dye = this.#primary
    } else {
      for (const [name, spec] of declared) this.#dyes[name] = generateDye(name, spec)
      this.#primary = this.#dyes[declared[0]?.[0] ?? ''] ?? ''
    }
  }

  get dye(): string {
    return this.#primary
  }

  get dyes(): Readonly<Record<string, string>> {
    return this.#dyes
  }

  get signal(): AbortSignal {
    return this.#abort.signal
  }

  abort(reason: unknown): void {
    this.#abort.abort(reason)
  }

  enterCleanup(): void {
    this.#phase = 'cleanup'
  }

  context(): FixtureContext {
    return {
      environment: this.environment,
      vars: this.vars,
      api: this.api,
      http: this.http,
      fetch: this.fetch,
      aws: this.aws,
      log: this.log,
    }
  }

  uid(name: string, spec?: DyeSpec): string {
    if (!name) throw new DyeConfigError('run.uid needs a name.')
    const existing = this.#dyes[name]
    if (existing) return existing
    const value = generateDye(name, spec ?? this.#dyeSpec)
    this.#dyes[name] = value
    return value
  }

  fixture<P, D>(fixture: Fixture<P, D>, params?: P, options: FixtureOptions = {}): Promise<D> {
    return this.#create({
      id: options.id ?? fixture.name,
      label: `create ${fixture.name}`,
      create: () =>
        Promise.resolve(
          fixture.create(
            { ...this.context(), run: this, fixtures: { ...this.#fixtures } },
            params as P,
          ),
        ),
      check: (data) => assertJson(data, fixture.name),
      ledger: (data) => ({
        kind: 'fixture',
        name: fixture.name,
        data: JSON.parse(JSON.stringify(data ?? null)) as Json,
      }),
      delete: (data) => Promise.resolve(fixture.delete(this.context(), data)),
    })
  }

  /** A fixture's lifecycle: trace, create, ledger, then cleanup last in first out (spec §11). */
  async #create<D>(spec: {
    id: string
    label: string
    create: () => Promise<D>
    check?: (data: D) => void
    ledger?: (data: D) => { kind: 'fixture' | 'http'; name: string; data: Json }
    delete?: (data: D) => Promise<void>
  }): Promise<D> {
    const entry = this.trace.begin('fixture', spec.id, spec.label)
    let data: D
    let ledger: { kind: 'fixture' | 'http'; name: string; data: Json } | undefined
    try {
      this.#markAction()
      data = await spec.create()
      spec.check?.(data)
      ledger = spec.ledger?.(data)
    } catch (error) {
      this.trace.fail(entry, errorSummary(error, 3))
      throw error
    }
    // Written before the test continues, so a crash from here on can still be cleaned up.
    const ledgerId =
      ledger && spec.delete
        ? await this.ledger?.record(ledger.kind, ledger.name, ledger.data)
        : undefined
    this.#fixtures[entry.id] = data
    const remove = spec.delete
    if (remove) {
      this.cleanup.add(async () => {
        await remove(data)
        if (ledgerId) await this.ledger?.done(ledgerId)
      }, `delete ${entry.id}`)
    }
    this.trace.succeed(entry)
    return data
  }

  #observe(kind: ReportObservation['kind'], o: Observation, problem?: string): void {
    this.observed.push({
      checkpoint: o.checkpoint,
      kind,
      at: o.at,
      ...(o.body !== undefined ? { body: o.body } : {}),
      attributes: o.attributes,
      meta: o.meta,
      ...(problem !== undefined ? { problem } : {}),
    })
  }

  [INTERNALS](): RunInternals {
    return {
      create: (spec) => this.#create(spec),
      warn: (message) => {
        this.warnings.push(message)
        this.log.warn(message)
      },
      adapterContext: () => this.#adapterContext('body'),
    }
  }

  async put(
    source: string | SourceRef,
    payload: unknown,
    options: PutOptions = {},
  ): Promise<PutResult> {
    const { ref, name } = this.#lookupSource(source)
    const raw = this.#nameOf(ref)
    const entry = this.trace.begin(
      'put',
      options.id ?? name ?? shortName(raw),
      `put ${ref.service} ${shortName(raw)}`,
    )

    let started = this.#clock.now()
    let outcome: Awaited<ReturnType<SourceRef['source']['put']>>
    try {
      const target = await this.#resolve(ref, raw)
      entry.label = `put ${ref.service} ${target.name}`
      const key = options.key ?? (ref.key !== undefined ? this.#evaluateKey(ref.key) : undefined)
      started = this.#clock.now()
      this.#markAction()
      outcome = await ref.source.put(this.#adapterContext('body'), target, {
        payload,
        options: { ...options, ...(key !== undefined ? { key } : {}) },
        marker: (options.marker ?? this.#marker) ? this.id : false,
        dye: this.dye,
      })
    } catch (error) {
      this.trace.fail(entry, errorSummary(error, 3))
      throw error
    }
    const ended = this.#clock.now()
    const at = outcome.at ?? requestMidpoint(started, ended)

    const descriptor = outcome.cleanup
    if (descriptor && options.cleanup !== false) {
      // Written before the test continues, so a crash from here on can still be cleaned up.
      const ledgerId = await this.ledger?.record(
        'aws',
        `${descriptor.service}.${descriptor.command}`,
        descriptor as unknown as Json,
      )
      this.cleanup.add(async () => {
        if (!ref.source.cleanup) {
          throw new Error(`The ${ref.service} adapter can't run ${descriptor.command}.`)
        }
        await ref.source.cleanup(this.#adapterContext('cleanup'), descriptor)
        if (ledgerId) await this.ledger?.done(ledgerId)
      }, `delete ${entry.id}`)
    }
    entry.detail.meta = outcome.meta
    this.trace.succeed(entry, at)
    return { id: entry.id, at, meta: outcome.meta }
  }

  reach(
    checkpoint: string | CheckpointRef,
    options?: ReachOptions & { count?: undefined },
  ): Promise<Observation>
  reach(
    checkpoint: string | CheckpointRef,
    options: ReachOptions & { count: number },
  ): Promise<Observation[]>
  async reach(
    checkpoint: string | CheckpointRef,
    options: ReachOptions = {},
  ): Promise<Observation | Observation[]> {
    const { ref, name } = this.#lookupCheckpoint(checkpoint, 'reach')
    const spec = ref.checkpoint
    const raw = this.#nameOf(ref)
    const id = options.id ?? name ?? shortName(raw)
    const after = spec.options.after
    const entry = this.trace.begin(
      'reach',
      id,
      `${ref.service} ${shortName(raw)}`,
      after ? { after } : {},
    )
    try {
      const withinMs =
        options.within !== undefined ? parseDuration(options.within, 'within') : this.#withinMs
      if (options.count !== undefined && (!Number.isInteger(options.count) || options.count < 1)) {
        throw new DyeConfigError(
          `count must be a whole number of at least 1, got ${options.count}.`,
        )
      }
      const found =
        spec.kind === 'tap'
          ? await this.#reachTap(entry, ref, spec, raw, options, withinMs, id)
          : [await this.#reachLookup(entry, ref, spec, raw, options, withinMs, id)]
      return options.count !== undefined ? found : (found[0] as Observation)
    } catch (error) {
      if (entry.status === 'running') this.trace.fail(entry, errorSummary(error, 3))
      throw error
    }
  }

  async #reachLookup(
    entry: TraceEntry,
    ref: CheckpointRef,
    spec: LookupCheckpoint,
    raw: string,
    options: ReachOptions,
    withinMs: number,
    id: string,
  ): Promise<Observation> {
    checkLookupOptions(options)
    const { target, query, match } = await this.#lookupQuery(ref, spec, raw, options)
    entry.label = `${ref.service} ${target.name}`
    let lastState: string | undefined
    try {
      const success = await poll(
        async () => {
          const result = await spec.adapter.lookup(this.#adapterContext('body'), target, query)
          if (!result.found) {
            lastState = result.state ?? 'not found'
            throw new NotYet(lastState)
          }
          const { at, ...seen } = result.observation
          const observation: Observation = {
            checkpoint: id,
            ...seen,
            // Replaced below with the poll's precision when the adapter has no time of its own.
            at: at ?? { ms: this.#clock.now(), clock: 'local', precisionMs: 0, source: 'observed' },
            observedAt: this.#clock.now(),
            duplicates: 0,
          }
          const problem = mismatch(match, observation)
          if (problem) {
            lastState = `found, but ${problem}`
            throw new NotYet(lastState)
          }
          return { observation, ownTime: at !== undefined }
        },
        this.#lookupPoll(options, withinMs),
      )
      const { observation, ownTime } = success.value
      if (!ownTime) {
        observation.at = {
          ms: success.at,
          clock: 'local',
          precisionMs: success.precisionMs,
          source: 'observed',
        }
      }
      entry.detail.attempts = success.attempts
      this.trace.succeed(entry, observation.at)
      this.#observe('matched', observation)
      return observation
    } catch (error) {
      if (!(error instanceof PollTimeout)) throw error
      entry.detail.attempts = error.attempts
      const lines = [
        `not reached within ${formatDuration(withinMs)} (${error.attempts} ${error.attempts === 1 ? 'try' : 'tries'})`,
      ]
      if (error.stillRunning) lines.push('the last try was still running at the deadline')
      if (lastState !== undefined) lines.push(`last state: ${lastState}`)
      if (error.lastError !== undefined && !(error.lastError instanceof NotYet)) {
        lines.push(`last error: ${errorSummary(error.lastError, 4)}`)
      }
      this.trace.fail(entry, lines.join('\n'), 'timeout')
      throw new DyeTimeoutError(`reach "${id}" ${lines.join('\n')}`, {
        cause: error.lastError,
      })
    }
  }

  async #reachTap(
    entry: TraceEntry,
    ref: CheckpointRef,
    spec: TapCheckpoint,
    raw: string,
    options: ReachOptions,
    withinMs: number,
    id: string,
  ): Promise<Observation[]> {
    checkTapOptions(options)
    const { info, path, value } = await this.#openTap(ref, spec, raw, options)
    entry.label = info.label
    const state = this.#state()
    await ensureCovered(state, info)
    const count = options.count ?? 1
    const outcome = await collectMatches(state, {
      checkpoint: id,
      tapId: info.tapId,
      path,
      value,
      match: options.match ?? spec.options.match,
      count,
      deadline: this.#clock.now() + withinMs,
      ...(info.via !== undefined ? { viaLogs: true } : {}),
    })
    entry.detail.matched = outcome.matched.length
    if (outcome.nearMisses.length > 0) entry.detail.nearMisses = outcome.nearMisses.length
    if (info.via !== undefined) entry.detail.via = info.via
    if (!outcome.timedOut) {
      const observations = outcome.matched.slice(0, count)
      if (info.via !== undefined) for (const o of observations) o.meta.via = info.via
      this.trace.succeed(entry, observations.at(-1)?.at)
      for (const o of observations) this.#observe('matched', o)
      return observations
    }
    for (const miss of outcome.nearMisses.slice(0, NEAR_MISSES_KEPT)) {
      this.#observe('near-miss', miss.observation, miss.problem)
    }
    const diagnosis = await state.taps.diagnose({
      tapId: info.tapId,
      path,
      value,
      windowStart: this.startedAt - this.#leadMs,
      dyes: Object.values(this.#dyes),
    })
    const lines = [
      `not reached within ${formatDuration(withinMs)}`,
      ...describeMiss(state, diagnosis, outcome, { path, count }),
    ]
    this.trace.fail(entry, lines.join('\n'), 'timeout')
    throw new DyeTimeoutError(`reach "${id}" ${lines.join('\n')}`)
  }

  async never(checkpoint: string | CheckpointRef, options: NeverOptions): Promise<void> {
    const { ref, name } = this.#lookupCheckpoint(checkpoint, 'never')
    const spec = ref.checkpoint
    const raw = this.#nameOf(ref)
    const id = options?.id ?? name ?? shortName(raw)
    const entry = this.trace.begin('never', id, `${ref.service} ${shortName(raw)}`)
    try {
      if (options?.within === undefined) {
        throw new DyeConfigError(
          'never needs within: how long nothing should arrive, e.g. { within: "5s" }.',
        )
      }
      const withinMs = parseDuration(options.within, 'within')
      entry.detail.withinMs = withinMs
      if (spec.kind === 'tap') await this.#neverTap(entry, ref, spec, raw, options, withinMs, id)
      else await this.#neverLookup(entry, ref, spec, raw, options, withinMs, id)
      this.trace.succeed(entry)
    } catch (error) {
      if (entry.status === 'running') this.trace.fail(entry, errorSummary(error, 3))
      throw error
    }
  }

  async #neverTap(
    entry: TraceEntry,
    ref: CheckpointRef,
    spec: TapCheckpoint,
    raw: string,
    options: NeverOptions,
    withinMs: number,
    id: string,
  ): Promise<void> {
    checkTapOptions(options)
    const { info, path, value } = await this.#openTap(ref, spec, raw, options)
    entry.label = info.label
    const state = this.#state()
    try {
      await ensureCovered(state, info)
    } catch (error) {
      if (!(error instanceof DyeTapError)) throw error
      throw new DyeTapError(`never "${id}" is inconclusive: ${error.message}`, { cause: error })
    }
    const from = this.#firstActionAt ?? this.#clock.now()
    const outcome = await collectMatches(state, {
      checkpoint: id,
      tapId: info.tapId,
      path,
      value,
      match: options.match ?? spec.options.match,
      count: 1,
      deadline: this.#clock.now() + withinMs,
      ...(info.via !== undefined ? { viaLogs: true } : {}),
    })
    const seen = outcome.matched[0]
    if (seen) {
      this.#observe('seen', seen)
      const at = seen.at.ms - this.startedAt
      const lines = [
        `seen at ${at < 0 ? '' : '+'}${formatDuration(at)}: ${show(seen.body, 120)}`,
        ...(seen.meta.messageId ? [`message ${String(seen.meta.messageId)}`] : []),
      ]
      this.trace.fail(entry, lines.join('\n'))
      throw new DyeAssertionError(`never "${id}" ${lines.join('\n')}`)
    }
    const { stats } = await state.taps.diagnose({
      tapId: info.tapId,
      path,
      value,
      windowStart: this.startedAt - this.#leadMs,
      dyes: [],
    })
    if (stats.lastErrorAt !== undefined && stats.lastErrorAt >= from) {
      throw new DyeTapError(
        `never "${id}" is inconclusive: the tap on ${info.label} failed to read during the window (${stats.lastError ?? 'unknown error'}).`,
      )
    }
    if (info.via !== undefined) {
      // Seeing the dye in a consumer's logs proves it arrived; not seeing it proves nothing.
      throw new DyeTapError(
        `never "${id}" is inconclusive: ${info.label} is watched through ${info.via} here, and a line that isn't logged proves nothing.`,
        {
          hint: 'Allow createTaps on the environment to watch it directly, or check something downstream with reach instead.',
        },
      )
    }
  }

  async #neverLookup(
    entry: TraceEntry,
    ref: CheckpointRef,
    spec: LookupCheckpoint,
    raw: string,
    options: NeverOptions,
    withinMs: number,
    id: string,
  ): Promise<void> {
    checkLookupOptions(options)
    const { target, query, match } = await this.#lookupQuery(ref, spec, raw, options)
    entry.label = `${ref.service} ${target.name}`
    let found: Observation | undefined
    try {
      const success = await poll(
        async () => {
          const result = await spec.adapter.lookup(this.#adapterContext('body'), target, query)
          if (!result.found) throw new NotYet(result.state ?? 'not found')
          const { at, ...seen } = result.observation
          const observation: Observation = {
            checkpoint: id,
            ...seen,
            at: at ?? { ms: this.#clock.now(), clock: 'local', precisionMs: 0, source: 'observed' },
            observedAt: this.#clock.now(),
            duplicates: 0,
          }
          if (mismatch(match, observation)) throw new NotYet('found, but it does not match')
          return observation
        },
        this.#lookupPoll(options, withinMs),
      )
      found = success.value
    } catch (error) {
      if (error instanceof PollTimeout) return
      throw error
    }
    this.#observe('seen', found)
    const lines = [`found: ${show(found.body ?? found.meta, 120)}`]
    this.trace.fail(entry, lines.join('\n'))
    throw new DyeAssertionError(`never "${id}" ${lines.join('\n')}`)
  }

  async tap(checkpoint: string | CheckpointRef): Promise<void> {
    const { ref, name } = this.#lookupCheckpoint(checkpoint, 'tap')
    const spec = ref.checkpoint
    const raw = this.#nameOf(ref)
    const entry = this.trace.begin('tap', 'taps', `${ref.service} ${shortName(raw)}`)
    try {
      if (spec.kind !== 'tap') {
        throw new DyeConfigError(
          `run.tap opens taps, and ${name ?? shortName(raw)} is a ${ref.service} lookup, which needs nothing opened.`,
        )
      }
      const { info } = await this.#openTap(ref, spec, raw, {})
      entry.label = info.label
      entry.detail.waitedMs = await ensureCovered(this.#state(), info)
      this.trace.succeed(entry)
    } catch (error) {
      if (entry.status === 'running') this.trace.fail(entry, errorSummary(error, 3))
      throw error
    }
  }

  /**
   * Opens the flow's taps before the test body runs, and waits until they cover the run (spec
   * §7.2), so a new SNS subscription's warm-up never hides the run's first message.
   */
  async openFlowTaps(): Promise<void> {
    const flow = this.#flow
    if (!flow || !this.#taps) return
    const taps = Object.values(flow.checkpoints).filter((ref) => ref.checkpoint.kind === 'tap')
    if (taps.length === 0) return
    let infos: TapInfo[]
    try {
      infos = await Promise.all(
        taps.map(async (ref) => {
          const { info } = await this.#openTap(
            ref,
            ref.checkpoint as TapCheckpoint,
            this.#nameOf(ref),
            {},
          )
          return info
        }),
      )
    } catch (error) {
      const entry = this.trace.begin('tap', 'taps', `open taps for flow ${flow.name}`)
      this.trace.fail(entry, errorSummary(error, 3))
      throw error
    }
    const latest = Math.max(...infos.map((info) => info.coversFrom))
    if (latest <= this.#clock.now()) return
    const waiting = infos.filter((info) => info.coversFrom > this.#clock.now())
    const entry = this.trace.begin(
      'tap',
      'taps',
      `warm up ${waiting.map((info) => info.label).join(', ')}`,
    )
    let waited = 0
    for (const info of infos) waited += await ensureCovered(this.#state(), info)
    entry.detail.waitedMs = waited
    this.trace.succeed(entry)
  }

  /** Resolves, opens and points a tap at what this run needs, and the correlation it waits on. */
  async #openTap(
    ref: CheckpointRef,
    spec: TapCheckpoint,
    raw: string,
    options: Pick<ReachOptions, 'correlate' | 'equals' | 'partitionKey'>,
  ): Promise<{ info: TapInfo; path: string; value: string }> {
    const taps = this.#taps
    if (!taps) {
      throw new DyeConfigError(
        `${ref.service} checkpoints need a tap host, which dye.run provides. This run has none.`,
      )
    }
    const path = normalizeCorrelate(options.correlate ?? spec.correlate)
    const value = String(options.equals ?? this.dye)
    if (spec.options.filter === 'dye-prefix' && !value.startsWith('dye-')) {
      throw new DyeConfigError(
        `${ref.service} ${shortName(raw)} uses filter: 'dye-prefix', which only delivers values starting with "dye-", but this reach expects "${value}". Use the default dye format, or drop the filter.`,
      )
    }
    const target = await this.#resolve(ref, raw)
    const opened = await taps.open(spec.adapter, {
      service: ref.service,
      target,
      options: {
        correlate: spec.correlate,
        ...(spec.options.filter !== undefined ? { filter: spec.options.filter } : {}),
        ...(spec.options.decode !== undefined ? { decode: spec.options.decode } : {}),
        ...(spec.options.logs !== undefined ? { logs: spec.options.logs } : {}),
      },
    })
    const key =
      options.partitionKey ??
      (spec.options.partitionKey !== undefined
        ? this.#evaluateKey(spec.options.partitionKey)
        : undefined)
    const info = await taps.include(
      opened.tapId,
      key !== undefined ? { partitionKey: String(key) } : 'all',
    )
    // Through logs, a line carries the dye anywhere; `correlate` points into the message itself.
    return { info, path: info.via !== undefined ? CONTAINS : path, value }
  }

  #state(): TapRunState {
    const taps = this.#taps
    if (!taps) throw new DyeConfigError('This run has no tap host.')
    this.#tapState ??= {
      runId: this.id,
      startedAt: this.startedAt,
      firstActionAt: () => this.#firstActionAt,
      clock: this.#clock,
      signal: this.signal,
      leadMs: this.#leadMs,
      taps,
    }
    return this.#tapState
  }

  /** Remembers the run's first fixture or put: taps must cover the run from then on. */
  #markAction(): void {
    this.#firstActionAt ??= this.#clock.now()
  }

  async #lookupQuery(
    ref: CheckpointRef,
    spec: LookupCheckpoint,
    raw: string,
    options: Pick<ReachOptions, 'key' | 'match'>,
  ): Promise<{ target: Resolved; query: LookupQuery; match: ReachOptions['match'] }> {
    const target = await this.#resolve(ref, raw)
    const key = options.key ?? this.#evaluateKey(spec.key)
    const match = options.match ?? spec.options.match
    const query: LookupQuery = {
      key,
      withBody: typeof match === 'function' || (isRecord(match) && 'body' in match),
      ...(spec.options.decode !== undefined ? { decode: spec.options.decode } : {}),
      ...(spec.options.timestampFrom !== undefined
        ? { timestampFrom: spec.options.timestampFrom }
        : {}),
    }
    return { target, query, match }
  }

  #lookupPoll(options: Pick<ReachOptions, 'interval'>, withinMs: number) {
    return {
      withinMs,
      intervalMs:
        options.interval !== undefined ? parseDuration(options.interval, 'interval') : undefined,
      backoff: DEFAULTS.lookupBackoff,
      clock: this.#clock,
      signal: this.signal,
      // Not-yet is the normal case; a permissions or configuration error won't fix itself.
      fatal: (error: unknown) => error instanceof DyeError,
    }
  }

  #lookupSource(source: string | SourceRef): { ref: SourceRef; name?: string } {
    if (typeof source !== 'string') {
      if (!isSourceRef(source)) {
        throw new DyeConfigError(
          'run.put needs a source name from the flow, or a source such as kinesis.stream(...).',
        )
      }
      return { ref: source }
    }
    const flow = this.#flow
    if (!flow) {
      throw new DyeConfigError(
        `run.put("${source}") uses a name, but this run has no flow. Use dye.run(flow, ...), or pass a source such as kinesis.stream(...).`,
      )
    }
    const ref = flow.sources[source]
    if (!ref) {
      const names = Object.keys(flow.sources)
      throw new DyeConfigError(
        `"${source}" isn't a source in flow "${flow.name}". Sources: ${names.join(', ') || 'none'}.`,
      )
    }
    return { ref, name: source }
  }

  #lookupCheckpoint(
    checkpoint: string | CheckpointRef,
    method: 'reach' | 'never' | 'tap',
  ): { ref: CheckpointRef; name?: string } {
    if (typeof checkpoint !== 'string') {
      if (!isCheckpointRef(checkpoint)) {
        throw new DyeConfigError(
          `run.${method} needs a checkpoint name from the flow, or a checkpoint such as dynamodb.table(name, { key }).`,
        )
      }
      return { ref: checkpoint }
    }
    const flow = this.#flow
    if (!flow) {
      throw new DyeConfigError(
        `run.${method}("${checkpoint}") uses a name, but this run has no flow. Use dye.run(flow, ...), or pass a checkpoint object.`,
      )
    }
    const ref = flow.checkpoints[checkpoint]
    if (!ref) {
      const names = Object.keys(flow.checkpoints)
      throw new DyeConfigError(
        `"${checkpoint}" isn't a checkpoint in flow "${flow.name}". Checkpoints: ${names.join(', ') || 'none'}.`,
      )
    }
    return { ref, name: checkpoint }
  }

  /** The ref's name or ARN in this environment. */
  #nameOf(ref: SourceRef | CheckpointRef): string {
    const name =
      typeof ref.name === 'function'
        ? ref.name({ environment: this.environment, vars: this.vars })
        : ref.name
    if (typeof name !== 'string' || name === '') {
      throw new DyeConfigError(`A ${ref.service} name resolved to ${JSON.stringify(name)}.`)
    }
    return name
  }

  /** Resolves a ref's name in this environment, once per session (spec §4.4). */
  #resolve(ref: SourceRef | CheckpointRef, name: string): Promise<Resolved> {
    const cacheKey = `${ref.service}|${name}`
    const cache = this.#adapters.resolved
    let resolved = cache.get(cacheKey)
    if (!resolved) {
      // No run signal: other runs in the session share the result.
      resolved = ref.adapter.resolve(this.#adapterContext('cleanup'), name)
      cache.set(cacheKey, resolved)
      resolved.catch(() => cache.delete(cacheKey))
    }
    return resolved
  }

  #evaluateKey<K>(key: KeyValue<K>): K {
    if (typeof key !== 'function') return key
    const context: KeyContext = {
      environment: this.environment,
      vars: this.vars,
      dye: this.dye,
      dyes: this.dyes,
    }
    return (key as (ctx: KeyContext) => K)(context)
  }

  #adapterContext(phase: 'body' | 'cleanup'): AdapterContext {
    return createAdapterContext({
      environment: this.environment,
      vars: this.vars,
      awsConfig: this.aws.config,
      session: this.#adapters,
      log: this.log,
      clock: this.#clock,
      // Cleanup runs even after the run timed out, so it never gets the run's signal.
      signal: phase === 'body' && this.#phase === 'body' ? this.signal : undefined,
    })
  }

  async step<T>(label: string, fn: () => Promise<T> | T): Promise<T> {
    const entry = this.trace.begin('step', label, label)
    try {
      const value = await fn()
      this.trace.succeed(entry)
      return value
    } catch (error) {
      this.trace.fail(entry, errorSummary(error, 3))
      throw error
    }
  }

  async sleep(duration: Duration, options: { id?: string } = {}): Promise<void> {
    const ms = parseDuration(duration, 'sleep')
    const entry = this.trace.begin('sleep', options.id ?? 'sleep', `sleep ${formatDuration(ms)}`)
    await this.#clock.sleep(ms, this.signal)
    this.trace.succeed(entry)
  }

  async eventually<T>(
    label: string,
    fn: (attempt: number) => Promise<T> | T,
    options: EventuallyOptions = {},
  ): Promise<T> {
    const withinMs =
      options.within !== undefined ? parseDuration(options.within, 'within') : this.#withinMs
    const intervalMs =
      options.interval !== undefined ? parseDuration(options.interval, 'interval') : undefined
    const entry = this.trace.begin('eventually', label, label)
    const exchanges: HttpExchange[] = []
    const relabel = () => {
      const last = exchanges.at(-1)
      if (last) entry.label = `${last.method} ${pathOf(last.url)}`
    }

    try {
      const success = await poll((n) => this.recorder.scoped(exchanges, () => fn(n)), {
        withinMs,
        intervalMs,
        backoff: DEFAULTS.eventuallyBackoff,
        clock: this.#clock,
        signal: this.signal,
      })
      relabel()
      entry.detail.attempts = success.attempts
      this.trace.succeed(entry, {
        ms: success.at,
        clock: 'local',
        precisionMs: success.precisionMs,
        source: 'observed',
      })
      return success.value
    } catch (error) {
      relabel()
      if (!(error instanceof PollTimeout)) {
        this.trace.fail(entry, errorSummary(error, 3))
        throw error
      }
      entry.detail.attempts = error.attempts
      const lines = [
        `still failing after ${formatDuration(withinMs)} (${error.attempts} ${error.attempts === 1 ? 'try' : 'tries'})`,
      ]
      if (error.stillRunning) lines.push('the last try was still running at the deadline')
      if (error.lastError !== undefined)
        lines.push(`last error: ${errorSummary(error.lastError, 4)}`)
      const last = exchanges.at(-1)
      if (last) lines.push(`last request: ${describeExchange(last)}`)
      this.trace.fail(entry, lines.join('\n'), 'timeout')
      throw new DyeTimeoutError(`eventually "${label}" ${lines.join('\n')}`, {
        cause: error.lastError,
      })
    }
  }

  onCleanup(fn: (ctx: FixtureContext) => unknown, label = 'cleanup'): void {
    this.cleanup.add(() => fn(this.context()), label)
  }
}

/** A lookup that found nothing yet, or something that doesn't match yet. Polling continues. */
class NotYet extends Error {}

/** Options that only make sense for taps (spec §7.5). */
function checkLookupOptions(options: ReachOptions | NeverOptions): void {
  if ('count' in options && options.count !== undefined && options.count !== 1) {
    throw new DyeConfigError('count is for taps: a lookup finds one item or object by its key.')
  }
  if (options.correlate !== undefined || options.equals !== undefined) {
    throw new DyeConfigError(
      'correlate and equals are for taps: a lookup finds its item or object by key. Use key, or match on what it finds.',
    )
  }
  if (options.partitionKey !== undefined) {
    throw new DyeConfigError('partitionKey is for Kinesis taps: it picks the shard to read.')
  }
}

/** Options that only make sense for lookups. */
function checkTapOptions(options: ReachOptions | NeverOptions): void {
  if (options.key !== undefined || options.interval !== undefined) {
    throw new DyeConfigError(
      'key and interval are for lookups: a tap matches messages by correlate and equals as they arrive.',
    )
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** `arn:aws:kinesis:…:stream/orders-in` → `orders-in`; plain names stay as they are. */
function shortName(name: string): string {
  if (!name.startsWith('arn:')) return name
  const resource = name.split(':').slice(5).join(':')
  return resource.split('/').at(-1) || resource.split(':').at(-1) || name
}

function pathOf(url: string): string {
  try {
    const parsed = new URL(url)
    return parsed.pathname + parsed.search
  } catch {
    return url
  }
}

/** Fixture data goes in the ledger, so it must survive JSON unchanged (spec §11.2). */
function assertJson(value: unknown, fixture: string, path = 'data'): void {
  const fail = (what: string) => {
    throw new DyeConfigError(
      `Fixture "${fixture}" returned ${path} that isn't plain JSON (${what}). Return ids and plain values, so "dye sweep" can delete it after a crash.`,
    )
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail(String(value))
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => {
      assertJson(item, fixture, `${path}[${i}]`)
    })
    return
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null)
      fail(`a ${proto?.constructor?.name ?? 'class'} instance`)
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) assertJson(item, fixture, `${path}.${key}`)
    }
    return
  }
  if (value === undefined && path === 'data') return
  fail(typeof value)
}

/**
 * Runs `fn` as one dye-test run: enforces the run timeout, always runs cleanup, and either returns
 * the result or throws the original error with the trace added to its message (spec §7.2).
 */
export async function executeRun<T, S extends SourceMap = NoRefs, C extends CheckpointMap = NoRefs>(
  init: Omit<RunInit, 'flow'> & { flow?: Flow<S, C> },
  fn: (run: Run<S, C>) => Promise<T> | T,
): Promise<RunResult<T>> {
  const clock = init.clock ?? systemClock
  const run = new RunContext(init as RunInit, clock)
  const external = init.signal
  const onAbort = () =>
    run.abort(external?.reason ?? new DyeError('interrupted', 'The run was interrupted.'))
  if (external?.aborted) onAbort()
  else external?.addEventListener('abort', onAbort, { once: true })
  const startedAt = clock.now()
  const timeoutMs =
    init.timeout !== undefined ? parseDuration(init.timeout, 'timeout') : DEFAULTS.runTimeoutMs

  let value: T | undefined
  let failure: { error: unknown } | undefined
  const stopTimer = new AbortController()
  const timer = clock.sleep(timeoutMs, stopTimer.signal).then(
    () => {
      const error = new DyeTimeoutError(`The run timed out after ${formatDuration(timeoutMs)}.`)
      run.abort(error)
      throw error
    },
    () => new Promise<never>(() => {}),
  )
  try {
    // The context checks names at runtime; the flow's types only narrow what callers may pass.
    const typed = run as unknown as Run<S, C>
    const body = async () => {
      await init.taps?.begin({ runId: run.id, startedAt: run.startedAt })
      await run.openFlowTaps()
      return fn(typed)
    }
    value = await Promise.race([body(), timer])
  } catch (error) {
    failure = { error }
  } finally {
    stopTimer.abort()
    external?.removeEventListener('abort', onAbort)
  }
  // The run's registrations go before cleanup: cleanup never waits on a tap.
  await init.taps?.end(run.id).catch((error: unknown) => {
    run.log.debug(`releasing the run's taps failed: ${errorSummary(error)}`)
  })

  run.enterCleanup()
  const cleanup: CleanupOutcome[] = await run.cleanup.runAll({
    clock,
    ...(init.cleanupTimeout !== undefined
      ? { totalTimeoutMs: parseDuration(init.cleanupTimeout, 'cleanupTimeout') }
      : {}),
  })
  const ledgerKept = (await run.ledger?.finish()) ? run.ledger?.file : undefined
  const cleanupFailed = cleanup.some((outcome) => outcome.status !== 'ok')
  const failsOnCleanup = cleanupFailed && init.cleanupFailures === 'fail'

  const report: RunReport = {
    runId: run.id,
    name: run.name,
    short: run.short,
    ...(init.environment ? { environment: init.environment.name } : {}),
    ...(init.environment?.localstack ? { localstack: true } : {}),
    status: failure || failsOnCleanup ? 'failed' : 'passed',
    startedAt,
    durationMs: clock.now() - startedAt,
    entries: run.trace.entries,
    cleanup,
    ...(ledgerKept ? { ledgerFile: ledgerKept } : {}),
    exchanges: run.recorder.all,
    observations: run.observed,
    warnings: run.warnings,
    ...(failure ? { error: describeError(failure.error) } : {}),
  }

  if (failure) throw attachReport(appendToMessage(failure.error, formatRun(report)), report)
  if (cleanupFailed) {
    const problems = cleanup
      .filter((outcome) => outcome.status !== 'ok')
      .map(
        (outcome) =>
          `  ${outcome.label}: ${outcome.status}${outcome.error ? `, ${outcome.error}` : ''}`,
      )
    const where = ledgerKept ? `\nRecorded in ${ledgerKept}; "dye sweep" will retry it.` : ''
    if (failsOnCleanup) {
      throw attachReport(
        appendToMessage(
          new DyeCleanupError(
            `Cleanup failed for run ${run.short}:\n${problems.join('\n')}${where}`,
          ),
          formatRun(report),
        ),
        report,
      )
    }
    run.log.warn(
      `cleanup failed for "${run.name}" (run ${run.short}):\n${problems.join('\n')}${where}`,
    )
  }
  if ((init.printTrace ?? traceSettingFromEnv()) === 'always') {
    const print = init.print ?? ((text: string) => console.log(text))
    print(formatRun(report, { color: colorEnabled() }))
  }
  return { value: value as T, trace: run.trace, report }
}

function traceSettingFromEnv(): 'always' | 'failures' {
  return process.env.DYE_TRACE === 'always' ? 'always' : 'failures'
}

function describeError(error: unknown): { name: string; message: string } {
  return error instanceof Error
    ? { name: error.name, message: error.message }
    : { name: 'Error', message: String(error) }
}
