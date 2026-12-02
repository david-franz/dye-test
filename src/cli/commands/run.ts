import { mkdir, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { dyeDir } from '../../core/config/local'
import { DyeConfigError } from '../../core/errors'
import { ensureReady, formatReadyResult } from '../../core/ready'
import { type JunitCase, junitXml } from '../../core/report/junit'
import { formatBanner, type Session, type SessionCache } from '../../core/session'
import { autoSweep, type SweepDeps } from '../../core/sweep'
import { formatDuration } from '../../core/time/duration'
import { colorEnabled, formatRun } from '../../core/trace/format'
import { runScenario, type ScenarioResult, sessionFlows } from '../../yaml/interpret'
import {
  displayPath,
  formatProblems,
  type LoadedScenario,
  loadScenarioFile,
  type Problem,
} from '../../yaml/load'
import { checkFlowNames, findScenarioFiles } from '../../yaml/scenarios'
import type { CliIo } from '../io'
import { type GlobalOptions, sessionRequest } from './env'

export interface RunCommandOptions {
  var?: string[]
  tag?: string[]
  grep?: string
  concurrency?: string
  reporter?: string[]
  out?: string
  bail?: boolean
  trace?: string
  skipReady?: boolean
}

export interface RunDeps {
  sweep: SweepDeps
  /** Aborted on Ctrl-C: running scenarios stop and clean up, and no more start. */
  signal: AbortSignal
  env?: NodeJS.ProcessEnv
  cwd?: string
  clock?: () => number
}

const REPORTERS = ['console', 'json', 'junit'] as const
type Reporter = (typeof REPORTERS)[number]

/** Exit code for an interrupted run, as shells use for SIGINT. */
export const INTERRUPTED = 130

/** `--var key=value`: values parse as YAML scalars, so `qty=2` is a number (spec §13.2). */
export function parseVars(values: readonly string[] = []): Record<string, unknown> {
  const vars: Record<string, unknown> = {}
  for (const item of values) {
    const at = item.indexOf('=')
    if (at <= 0) throw new DyeConfigError(`--var "${item}" should look like key=value.`)
    const raw = item.slice(at + 1)
    let value: unknown = raw
    try {
      value = raw === '' ? '' : parseYaml(raw)
    } catch {
      value = raw
    }
    vars[item.slice(0, at)] = value
  }
  return vars
}

interface Settings {
  vars: Record<string, unknown>
  tags: string[]
  grep?: string
  concurrency: number
  reporters: Reporter[]
  bail: boolean
  trace: 'always' | 'failures'
}

export function parseRunOptions(options: RunCommandOptions, env: NodeJS.ProcessEnv): Settings {
  const concurrency = options.concurrency !== undefined ? Number(options.concurrency) : 4
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new DyeConfigError(
      `--concurrency must be a whole number of at least 1, got "${options.concurrency}".`,
    )
  }
  const reporters = (options.reporter?.length ? options.reporter : ['console']).flatMap((r) =>
    r.split(','),
  )
  for (const reporter of reporters) {
    if (!(REPORTERS as readonly string[]).includes(reporter)) {
      throw new DyeConfigError(`--reporter "${reporter}" isn't one of ${REPORTERS.join(', ')}.`)
    }
  }
  const trace = options.trace ?? env.DYE_TRACE ?? 'always'
  if (trace !== 'always' && trace !== 'failures') {
    throw new DyeConfigError(`--trace is always or failures, got "${trace}".`)
  }
  return {
    vars: parseVars(options.var),
    tags: options.tag ?? [],
    ...(options.grep ? { grep: options.grep } : {}),
    concurrency,
    reporters: [...new Set(reporters)] as Reporter[],
    bail: options.bail ?? false,
    trace,
  }
}

/** Scenarios with every tag asked for, and a name containing `grep` (spec §13.2). */
export function selectScenarios(
  scenarios: readonly LoadedScenario[],
  filters: { tags: readonly string[]; grep?: string },
): LoadedScenario[] {
  const grep = filters.grep?.toLowerCase()
  return scenarios.filter(
    (s) =>
      filters.tags.every((tag) => s.tags.includes(tag)) &&
      (grep === undefined || s.name.toLowerCase().includes(grep)),
  )
}

/**
 * Runs `work` on each item, `concurrency` at a time, starting them in order. Stops starting new
 * items once `stop()` says so; items already running finish. Results are in the items' order,
 * whatever order they finish in, and leave out items that never started.
 */
export async function pool<T, R>(
  items: readonly T[],
  concurrency: number,
  work: (item: T) => Promise<R>,
  stop: () => boolean,
): Promise<R[]> {
  const results: { index: number; result: R }[] = []
  let next = 0
  const worker = async () => {
    while (next < items.length && !stop()) {
      const index = next++
      results.push({ index, result: await work(items[index] as T) })
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker))
  return results.sort((a, b) => a.index - b.index).map((r) => r.result)
}

/** `dye run [paths…]` (spec §13.2): YAML scenarios against one environment. */
export async function runCommand(
  paths: readonly string[],
  options: RunCommandOptions,
  sessions: SessionCache,
  io: CliIo,
  globals: GlobalOptions,
  deps: RunDeps,
): Promise<void> {
  const env = deps.env ?? process.env
  const now = deps.clock ?? Date.now
  const settings = parseRunOptions(options, env)
  const session = await sessions.get({ ...sessionRequest(globals), processEnv: env })
  io.out(formatBanner(session))
  if (!options.skipReady) {
    for (const result of await ensureReady(session, { env })) io.out(formatReadyResult(result))
  }
  await autoSweep(session, deps.sweep)

  const scenarios = await loadAll(session, paths, deps.cwd ?? process.cwd(), io)
  if (!scenarios) return
  const selected = selectScenarios(scenarios, settings)
  if (selected.length === 0) {
    io.err(
      scenarios.length === 0
        ? 'dye: no scenarios found (looked for *.dye.yaml).'
        : `dye: none of the ${scenarios.length} scenarios match the filters.`,
    )
    io.setExitCode(2)
    return
  }

  const out = resolve(
    deps.cwd ?? process.cwd(),
    options.out ??
      (session.loaded.config.report?.dir
        ? resolve(session.loaded.root, session.loaded.config.report.dir)
        : join(dyeDir(session.loaded.root), 'runs')),
  )
  const toConsole = settings.reporters.includes('console')
  const color = colorEnabled() && !env.CI
  const started = now()
  let failed = false
  const results = await pool(
    selected,
    settings.concurrency,
    async (scenario) => {
      const result = await runScenario(session, scenario, {
        vars: settings.vars,
        printTrace: 'failures',
        env,
        signal: deps.signal,
        reportDir: out,
      })
      if (result.status === 'failed') failed = true
      if (toConsole) io.out(`\n${describe(result, settings.trace, color)}`)
      return result
    },
    () => deps.signal.aborted || (settings.bail && failed),
  )
  const durationMs = now() - started

  const counts = { passed: 0, failed: 0, skipped: 0 }
  for (const r of results) counts[r.status]++
  const notRun = selected.length - results.length
  if (toConsole) {
    const parts = [`${counts.passed} passed`]
    if (counts.failed) parts.push(`${counts.failed} failed`)
    if (counts.skipped) parts.push(`${counts.skipped} skipped`)
    if (notRun) parts.push(`${notRun} not run`)
    io.out(
      `\n${selected.length} scenario${selected.length === 1 ? '' : 's'}: ${parts.join(', ')} in ${formatDuration(durationMs)}`,
    )
    io.out(`reports: ${displayPath(out)}`)
  }
  if (settings.reporters.includes('json')) {
    io.out(`json: ${displayPath(await writeSummary(out, session, results, started, durationMs))}`)
  }
  if (settings.reporters.includes('junit')) {
    io.out(`junit: ${displayPath(await writeJunit(out, session, results, started, durationMs))}`)
  }
  if (deps.signal.aborted) io.setExitCode(INTERRUPTED)
  else if (counts.failed > 0) io.setExitCode(1)
}

/** Loads and checks every scenario before any runs. Problems end the command with exit 2. */
async function loadAll(
  session: Session,
  paths: readonly string[],
  cwd: string,
  io: CliIo,
): Promise<LoadedScenario[] | undefined> {
  const files = await findScenarioFiles(paths, {
    cwd: paths.length > 0 ? cwd : session.loaded.root,
    patterns: session.loaded.config.scenarios,
  })
  if (paths.length > 0 && files.length === 0) {
    io.err(`dye: no scenarios match ${paths.join(' ')}`)
    io.setExitCode(2)
    return undefined
  }
  const problems: Problem[] = []
  const scenarios: LoadedScenario[] = []
  for (const file of files) {
    const loaded = await loadScenarioFile(file)
    problems.push(...loaded.problems)
    if (loaded.scenario) {
      if (loaded.scenario.flow) {
        problems.push(...checkFlowNames(loaded.scenario, await sessionFlows(session)))
      }
      scenarios.push(loaded.scenario)
    }
  }
  if (problems.length > 0) {
    io.err(`dye: some scenarios aren't valid, so none were run:\n${formatProblems(problems)}`)
    io.setExitCode(2)
    return undefined
  }
  return scenarios
}

/** A finished scenario for the console: its trace, and the error's first line (spec §14). */
function describe(result: ScenarioResult, trace: 'always' | 'failures', color: boolean): string {
  const { scenario } = result
  if (result.status === 'skipped') return `- ${scenario.name}   skipped: ${result.reason}`
  const lines: string[] = []
  if (result.report) {
    const text = formatRun(result.report, { color })
    lines.push(
      result.status === 'passed' && trace === 'failures' ? (text.split('\n')[0] ?? '') : text,
    )
  } else {
    lines.push(`✗ ${scenario.name}`)
  }
  if (result.status === 'failed') {
    const message = result.error instanceof Error ? result.error.message : String(result.error)
    lines.push(`  error: ${message.split('\n')[0]}`)
  }
  return lines.join('\n')
}

function caseFor(result: ScenarioResult, root: string): JunitCase {
  const file = relative(root, result.scenario.file) || result.scenario.file
  const base = { name: result.scenario.name, file, durationMs: result.report?.durationMs ?? 0 }
  if (result.status === 'skipped') {
    return { ...base, status: 'skipped', skipped: result.reason ?? 'skipped' }
  }
  const output = result.report ? formatRun(result.report) : undefined
  if (result.status === 'passed')
    return { ...base, status: 'passed', ...(output ? { output } : {}) }
  const error = result.error instanceof Error ? result.error : new Error(String(result.error))
  const stuck = output
    ?.split('\n')
    .find((line) => /^\s+(stuck between|stuck at|failed after)/.test(line))
  return {
    ...base,
    status: 'failed',
    failure: {
      message: stuck?.trim() ?? error.message.split('\n')[0] ?? 'failed',
      type: error.name,
      detail: error.message.split('\n\n')[0] ?? error.message,
    },
    ...(output ? { output } : {}),
  }
}

async function writeJunit(
  out: string,
  session: Session,
  results: readonly ScenarioResult[],
  started: number,
  durationMs: number,
): Promise<string> {
  await mkdir(out, { recursive: true })
  const file = join(out, 'junit.xml')
  const xml = junitXml(
    results.map((r) => caseFor(r, session.loaded.root)),
    { suite: `dye run (${session.info.name})`, timestamp: new Date(started), durationMs },
  )
  await writeFile(file, xml)
  return file
}

async function writeSummary(
  out: string,
  session: Session,
  results: readonly ScenarioResult[],
  started: number,
  durationMs: number,
): Promise<string> {
  await mkdir(out, { recursive: true })
  const file = join(out, 'report.json')
  const summary = {
    version: 1,
    environment: session.info.name,
    account: session.info.accountId,
    startedAt: new Date(started).toISOString(),
    durationMs,
    scenarios: results.map((r) => ({
      name: r.scenario.name,
      file: relative(session.loaded.root, r.scenario.file) || r.scenario.file,
      status: r.status,
      ...(r.report ? { runId: r.report.runId, durationMs: r.report.durationMs } : {}),
      ...(r.reportFile ? { report: r.reportFile } : {}),
      ...(r.reason ? { reason: r.reason } : {}),
      ...(r.status === 'failed'
        ? { error: (r.error instanceof Error ? r.error.message : String(r.error)).split('\n\n')[0] }
        : {}),
    })),
  }
  await writeFile(file, `${JSON.stringify(summary, null, 2)}\n`)
  return file
}
