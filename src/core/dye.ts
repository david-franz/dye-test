import { resolve } from 'node:path'
import { type CheckpointMap, type Flow, isFlow, type SourceMap } from './flow'
import type { EnvironmentConnector } from './ports'
import { ensureReady, formatReadyResult } from './ready'
import { writeRunReport } from './report/json'
import type { DyeSpec } from './run/ids'
import { executeRun, type Run, type RunReport, type RunResult, reportOf } from './run/run'
import { runInitFor } from './runs'
import { type Session, SessionCache } from './session'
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
    const init = runInitFor(session, {
      name: options.name ?? currentTestName() ?? flow?.name ?? 'dye run',
      ...(flow ? { flow } : {}),
      ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
      ...(options.dyes ? { dyes: options.dyes } : {}),
    })
    try {
      const result = await executeRun(init, fn)
      await writeReport(session, result.report)
      return result
    } catch (error) {
      const report = reportOf(error)
      if (report) await writeReport(session, report)
      throw error
    }
  }
  return { run: run as Dye['run'] }
}

/** Tests write a JSON report when the config sets `report.dir` (spec §14). */
async function writeReport(session: Session, report: RunReport): Promise<void> {
  const settings = session.loaded.config.report
  if (!settings?.dir) return
  try {
    await writeRunReport(resolve(session.loaded.root, settings.dir), report, {
      account: session.info.accountId,
      ...(settings.payloads ? { payloads: settings.payloads } : {}),
    })
  } catch (error) {
    session.log.warn(`couldn't write the run's report: ${(error as Error).message}`)
  }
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
