import { join } from 'node:path'
import { dyeDir } from './config/local'
import { type CheckpointMap, type Flow, isFlow, type SourceMap } from './flow'
import type { EnvironmentConnector } from './ports'
import { ensureReady, formatReadyResult } from './ready'
import type { DyeSpec } from './run/ids'
import { executeRun, type Run, type RunResult } from './run/run'
import { buildApis, type Session, SessionCache } from './session'
import { BrokerClient, brokerAddress } from './taps/broker'
import { TapRouter } from './taps/router'
import { createTapHost } from './taps/session'
import type { TapService } from './taps/types'
import type { Duration } from './time/duration'

export interface RunOptions {
  /** Shown in output. Default: the current test's name, else the flow's name. */
  name?: string
  /** Environment for this run. Default: DYE_ENV, `dye env use`, then defaultEnvironment. */
  env?: string
  /** The whole run, excluding cleanup. Default 5m. */
  timeout?: Duration
  /** Named dyes; the first is the primary (`run.dye`). */
  dyes?: Record<string, DyeSpec>
}

export interface Dye {
  /** Runs `fn` against a flow: its names are typed, and its taps open before fixtures. */
  run<S extends SourceMap, C extends CheckpointMap, T>(
    flow: Flow<S, C>,
    fn: (run: Run<S, C>) => Promise<T> | T,
    options?: RunOptions,
  ): Promise<RunResult<T>>
  /** Runs `fn` without a flow: `put` and `reach` take objects from `dye-test/aws`. */
  run<T>(fn: (run: Run) => Promise<T> | T, options?: RunOptions): Promise<RunResult<T>>
}

/** Builds the `dye` namespace around a connector. src/index.ts passes the AWS one. */
export function createDye(
  connector: EnvironmentConnector,
  sessions = new SessionCache(connector),
): Dye {
  // One tap service per session (environment), shared by every run in the process: the test
  // runner's broker when the global setup started one for this environment, else a host in this
  // process (spec §9.1, §9.2).
  const hosts = new WeakMap<Session, TapService>()
  const tapsFor = (session: Session): TapService => {
    let taps = hosts.get(session)
    if (!taps) {
      taps = new TapRouter({
        ...brokerFor(session),
        local: () => createTapHost(session),
        log: session.log,
      })
      hosts.set(session, taps)
    }
    return taps
  }

  async function run<T>(
    flowOrFn: Flow | ((run: Run) => Promise<T> | T),
    fnOrOptions?: ((run: Run) => Promise<T> | T) | RunOptions,
    maybeOptions?: RunOptions,
  ): Promise<RunResult<T>> {
    const flow = isFlow(flowOrFn) ? flowOrFn : undefined
    const fn = (flow ? fnOrOptions : flowOrFn) as (run: Run) => Promise<T> | T
    const options = ((flow ? maybeOptions : fnOrOptions) ?? {}) as RunOptions

    const session = await sessions.get(
      options.env ? { env: { name: options.env, source: 'options' } } : {},
    )
    for (const result of await ensureReady(session)) session.log.info(formatReadyResult(result))
    const { config } = session.loaded
    return executeRun(
      {
        name: options.name ?? currentTestName() ?? flow?.name ?? 'dye run',
        owner: session.owner,
        environment: session.info,
        vars: session.environment.vars,
        apis: buildApis(config, session),
        awsConfig: session.connection.awsConfig,
        adapterSession: session.adapters,
        taps: tapsFor(session),
        ...(flow ? { flow } : {}),
        ledgerDir: join(dyeDir(session.loaded.root), 'ledger'),
        log: session.log,
        ...(config.cleanupFailures ? { cleanupFailures: config.cleanupFailures } : {}),
        ...(config.defaults?.cleanupTimeout !== undefined
          ? { cleanupTimeout: config.defaults.cleanupTimeout }
          : {}),
        ...(config.marker !== undefined ? { marker: config.marker } : {}),
        ...(options.timeout !== undefined
          ? { timeout: options.timeout }
          : config.defaults?.timeout !== undefined
            ? { timeout: config.defaults.timeout }
            : {}),
        ...(config.defaults?.within !== undefined ? { within: config.defaults.within } : {}),
        ...(options.dyes ? { dyes: options.dyes } : {}),
        ...(config.dye ? { dyeSpec: config.dye } : {}),
      },
      fn,
    )
  }
  return { run: run as Dye['run'] }
}

/** The global setup's broker, if it serves this session's environment and account. */
function brokerFor(session: Session): { broker?: TapService } {
  const address = brokerAddress()
  if (!address) return {}
  if (address.environment !== session.info.name || address.account !== session.info.accountId) {
    session.log.debug(
      `the tap broker serves ${address.environment} (${address.account}); this run uses ${session.info.name}, so its taps are hosted here`,
    )
    return {}
  }
  return { broker: new BrokerClient(address) }
}

/**
 * The running test's name. Vitest and Jest both keep expect's state under this global symbol, so
 * this works without importing either runner. Undefined outside a test.
 */
export function currentTestName(): string | undefined {
  const holder = (globalThis as Record<symbol, unknown>)[Symbol.for('$$jest-matchers-object')] as
    | { state?: { currentTestName?: unknown } }
    | undefined
  const name = holder?.state?.currentTestName
  return typeof name === 'string' && name !== '' ? name : undefined
}
