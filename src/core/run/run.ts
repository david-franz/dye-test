import { createHttpClient, type HttpClient, type HttpClientInit } from '../../http/client'
import { createRunFetch, type FetchApi } from '../../http/fetch'
import type { Fixture, FixtureContext, Json } from '../cleanup/fixture'
import { LocalLedger } from '../cleanup/ledger'
import { CleanupRegistry } from '../cleanup/registry'
import { DEFAULTS } from '../defaults'
import {
  appendToMessage,
  DyeCleanupError,
  DyeConfigError,
  DyeTimeoutError,
  errorSummary,
} from '../errors'
import { createLogger, type Logger } from '../log'
import type { EnvInfo, Vars } from '../ports'
import { type Clock, systemClock } from '../time/clock'
import { type Duration, formatDuration, parseDuration } from '../time/duration'
import { type CleanupOutcome, colorEnabled, formatRun, type RunSummary } from '../trace/format'
import { Trace } from '../trace/trace'
import { describeExchange, ExchangeRecorder, type HttpExchange } from './exchanges'
import { createRunId, type DyeSpec, defaultOwner, generateDye, sanitizeOwner } from './ids'
import { PollTimeout, poll } from './poll'

export interface EventuallyOptions {
  within?: Duration
  /** Set: a fixed wait, no backoff. Unset: back off from 500 ms to 5 s (spec §7.7). */
  interval?: Duration
}

/** The object a test receives (spec §7.1). Grows as milestones add sources and checkpoints. */
export interface Run {
  readonly id: string
  readonly short: string
  readonly name: string
  /** The primary dye. */
  readonly dye: string
  readonly dyes: Readonly<Record<string, string>>
  /** Creates a named dye, or returns the one already created under that name. */
  uid(name: string, spec?: DyeSpec): string
  /** Creates a fixture for this run and registers its delete for cleanup (spec §11). */
  fixture<P, D>(fixture: Fixture<P, D>, params?: P): Promise<D>
  step<T>(label: string, fn: () => Promise<T> | T): Promise<T>
  sleep(duration: Duration): Promise<void>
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

/** An API client's settings, before the run adds its marker, signal and recorder. */
export type ApiClientSpec = Omit<HttpClientInit, 'marker' | 'signal' | 'recorder'>

export interface RunReport extends RunSummary {
  runId: string
  exchanges: readonly HttpExchange[]
  error?: { name: string; message: string }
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
  /** Fail a passing test when cleanup fails, or just warn (default). */
  cleanupFailures?: 'warn' | 'fail'
  /** The whole cleanup's time budget. Default 2m; each entry also has 30s. */
  cleanupTimeout?: Duration
  /** Print the trace for passing runs too (spec §14). Failures always carry it. */
  printTrace?: 'always' | 'failures'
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
  #phase: 'body' | 'cleanup' = 'body'

  constructor(init: RunInit, clock: Clock) {
    const owner = sanitizeOwner(init.owner ?? defaultOwner())
    const { id, short } = createRunId(owner)
    this.id = id
    this.short = short
    this.name = init.name
    this.#clock = clock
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
    this.ledger = init.ledgerDir
      ? new LocalLedger(init.ledgerDir, { runId: id, owner, environment: this.environment.name })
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

  async fixture<P, D>(fixture: Fixture<P, D>, params?: P): Promise<D> {
    const entry = this.trace.begin('fixture', fixture.name, `create ${fixture.name}`)
    let data: D
    try {
      data = await fixture.create(
        { ...this.context(), run: this, fixtures: { ...this.#fixtures } },
        params as P,
      )
      assertJson(data, fixture.name)
    } catch (error) {
      this.trace.fail(entry, errorSummary(error, 3))
      throw error
    }
    // Written before the test continues, so a crash from here on can still be cleaned up.
    const ledgerId = await this.ledger?.record(
      'fixture',
      fixture.name,
      JSON.parse(JSON.stringify(data ?? null)) as Json,
    )
    this.#fixtures[entry.id] = data
    this.cleanup.add(async () => {
      await fixture.delete(this.context(), data)
      if (ledgerId) await this.ledger?.done(ledgerId)
    }, `delete ${entry.id}`)
    this.trace.succeed(entry)
    return data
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

  async sleep(duration: Duration): Promise<void> {
    const ms = parseDuration(duration, 'sleep')
    const entry = this.trace.begin('sleep', 'sleep', `sleep ${formatDuration(ms)}`)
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
export async function executeRun<T>(
  init: RunInit,
  fn: (run: Run) => Promise<T> | T,
): Promise<RunResult<T>> {
  const clock = init.clock ?? systemClock
  const run = new RunContext(init, clock)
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
    value = await Promise.race([Promise.resolve().then(() => fn(run)), timer])
  } catch (error) {
    failure = { error }
  } finally {
    stopTimer.abort()
  }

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
    ...(failure ? { error: describeError(failure.error) } : {}),
  }

  if (failure) throw appendToMessage(failure.error, formatRun(report))
  if (cleanupFailed) {
    const problems = cleanup
      .filter((outcome) => outcome.status !== 'ok')
      .map(
        (outcome) =>
          `  ${outcome.label}: ${outcome.status}${outcome.error ? `, ${outcome.error}` : ''}`,
      )
    const where = ledgerKept ? `\nRecorded in ${ledgerKept}; "dye sweep" will retry it.` : ''
    if (failsOnCleanup) {
      throw appendToMessage(
        new DyeCleanupError(`Cleanup failed for run ${run.short}:\n${problems.join('\n')}${where}`),
        formatRun(report),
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
