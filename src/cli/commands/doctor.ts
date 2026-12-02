import { relative } from 'node:path'
import { checkResource, type ProbeOwner, probeTapQueue } from '../../aws/check'
import { type CheckpointRef, createAdapterContext, type SourceRef } from '../../core/adapters'
import { DyeNotReadyError } from '../../core/errors'
import { formatReadyResult, readinessSkipped, runReadiness } from '../../core/ready'
import { buildApis, formatBanner, type Session, type SessionCache } from '../../core/session'
import { hostTag } from '../../core/taps/paths'
import { systemClock } from '../../core/time/clock'
import { parseTarget, type Scheme } from '../../core/uri'
import { sessionFlows } from '../../yaml/interpret'
import { type LoadedScenario, loadScenarioFile } from '../../yaml/load'
import { checkFlowNames, findScenarioFiles } from '../../yaml/scenarios'
import { interpolateString, referencesIn, type Scope } from '../../yaml/template'
import type { CliIo } from '../io'
import { type GlobalOptions, sessionRequest } from './env'

export interface DoctorOptions {
  probeTaps?: boolean
}

export interface DoctorDeps {
  env?: NodeJS.ProcessEnv
  cwd?: string
  /** For the API and LocalStack checks. Default: global fetch. */
  fetch?: typeof fetch
  /** How long an API or LocalStack request may take. Default 10 s. */
  timeoutMs?: number
}

/** One line of doctor's output. */
export interface DoctorLine {
  status: 'ok' | 'failed' | 'skipped'
  what: string
  detail: string
}

/** A resource to check, and where it came from. */
interface ResourceUse {
  scheme: Scheme
  name: string
  from: string[]
}

const MARK = { ok: '✓', failed: '✗', skipped: '-' } as const

/**
 * `dye doctor [paths…]` (spec §13.3): the banner and guard, the readiness checks, then every
 * resource in the config's flows and in the given scenarios, the APIs and LocalStack, with
 * read-only calls. One line per check; exit 1 if any failed.
 */
export async function doctorCommand(
  paths: readonly string[],
  options: DoctorOptions,
  sessions: SessionCache,
  io: CliIo,
  globals: GlobalOptions,
  deps: DoctorDeps = {},
): Promise<void> {
  const env = deps.env ?? process.env
  const session = await sessions.get({ ...sessionRequest(globals), processEnv: env })
  io.out(formatBanner(session))
  io.out(
    session.environment.createTaps
      ? 'taps: createTaps is on, so dye-test may create its own dyetest-* queues and subscriptions here'
      : 'taps: createTaps is off, so dye-test creates nothing here',
  )
  const lines: DoctorLine[] = []
  const print = (line: DoctorLine) => {
    lines.push(line)
    io.out(formatLine(line))
  }

  if (session.environment.kind === 'localstack' && session.environment.endpoint) {
    print(await checkLocalstack(session.environment.endpoint, deps))
  }
  for (const line of await checkReadiness(session, env)) print(line)
  for (const line of await checkApis(session, deps)) print(line)

  const uses = new Map<string, ResourceUse>()
  const add = (scheme: Scheme, name: string, from: string) => {
    const key = `${scheme}|${name}`
    const use = uses.get(key) ?? { scheme, name, from: [] }
    if (!use.from.includes(from)) use.from.push(from)
    uses.set(key, use)
  }
  for (const line of await flowResources(session, add)) print(line)
  for (const line of await scenarioResources(session, paths, deps.cwd ?? process.cwd(), env, add)) {
    print(line)
  }
  const ctx = adapterContext(session)
  const checked = await Promise.all(
    [...uses.values()].map(async (use): Promise<DoctorLine> => {
      const what = `${use.scheme} ${use.name}`
      const from = `(${use.from.join(', ')})`
      try {
        const { action } = await checkResource(ctx, use.scheme, use.name)
        return { status: 'ok', what, detail: `${action.split(':')[1]} ${from}` }
      } catch (error) {
        return { status: 'failed', what, detail: `${firstLine(error)} ${from}` }
      }
    }),
  )
  for (const line of checked) print(line)

  if (options.probeTaps && !session.environment.createTaps) {
    print({
      status: 'skipped',
      what: 'tap queues',
      detail: "createTaps is off, so dye-test won't create a probe queue",
    })
  } else if (options.probeTaps) {
    const who: ProbeOwner = { owner: session.owner, hostTag: hostTag() }
    try {
      const name = await probeTapQueue(ctx, who)
      print({ status: 'ok', what: 'tap queues', detail: `created and deleted ${name}` })
    } catch (error) {
      print({ status: 'failed', what: 'tap queues', detail: firstLine(error) })
    }
  }

  const failed = lines.filter((l) => l.status === 'failed').length
  const passed = lines.filter((l) => l.status === 'ok').length
  io.out(`\ndoctor: ${passed} passed${failed > 0 ? `, ${failed} failed` : ''}`)
  if (failed > 0) io.setExitCode(1)
}

export function formatLine(line: DoctorLine): string {
  return `${MARK[line.status]} ${line.what}${line.detail ? `  ${line.detail}` : ''}`
}

/** An error's first line, without its full stop, so a "(from …)" can follow it. */
function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return (message.split('\n')[0] ?? message).replace(/\.$/, '')
}

/** A file as the output shows it: relative to the config, like `dye run`'s reports. */
function shownPath(session: Session, file: string): string {
  const path = relative(session.loaded.root, file)
  return path && !path.startsWith('..') ? path : file
}

function adapterContext(session: Session) {
  return createAdapterContext({
    environment: session.info,
    vars: session.environment.vars,
    awsConfig: session.connection.awsConfig,
    session: session.adapters,
    log: session.log,
    clock: systemClock,
  })
}

async function checkLocalstack(endpoint: string, deps: DoctorDeps): Promise<DoctorLine> {
  const url = `${endpoint.replace(/\/$/, '')}/_localstack/health`
  const what = `localstack ${endpoint}`
  try {
    const res = await (deps.fetch ?? fetch)(url, {
      signal: AbortSignal.timeout(deps.timeoutMs ?? 10_000),
    })
    if (!res.ok) return { status: 'failed', what, detail: `health check returned ${res.status}` }
    return { status: 'ok', what, detail: 'healthy' }
  } catch (error) {
    return { status: 'failed', what, detail: `not reachable: ${firstLine(error)}` }
  }
}

async function checkReadiness(session: Session, env: NodeJS.ProcessEnv): Promise<DoctorLine[]> {
  const checks = session.loaded.config.environments[session.info.name]?.ready ?? []
  if (checks.length === 0) return []
  if (readinessSkipped(env)) {
    return [{ status: 'skipped', what: 'ready', detail: 'skipped (DYE_SKIP_READY)' }]
  }
  try {
    return (await runReadiness(session)).map((result) => ({
      status: 'ok',
      what: 'ready',
      detail: formatReadyResult(result).replace(/^ready: /, ''),
    }))
  } catch (error) {
    if (!(error instanceof DyeNotReadyError)) throw error
    return [{ status: 'failed', what: 'ready', detail: firstLine(error) }]
  }
}

/** Each API's base URL: any HTTP response means it's reachable (spec §13.3). */
async function checkApis(session: Session, deps: DoctorDeps): Promise<DoctorLine[]> {
  const specs = buildApis(session.loaded.config, session)
  return Promise.all(
    Object.entries(specs).map(async ([name, spec]): Promise<DoctorLine> => {
      const what = `api ${name}`
      if (!spec.baseUrl) return { status: 'skipped', what, detail: 'no baseUrl' }
      try {
        const res = await (deps.fetch ?? fetch)(spec.baseUrl, {
          signal: AbortSignal.timeout(deps.timeoutMs ?? 10_000),
        })
        await res.body?.cancel()
        return { status: 'ok', what, detail: `${spec.baseUrl} responded ${res.status}` }
      } catch (error) {
        return {
          status: 'failed',
          what,
          detail: `${spec.baseUrl} not reachable: ${firstLine(error)}`,
        }
      }
    }),
  )
}

/** Every source and checkpoint in the config's flows. */
async function flowResources(
  session: Session,
  add: (scheme: Scheme, name: string, from: string) => void,
): Promise<DoctorLine[]> {
  let flows: Awaited<ReturnType<typeof sessionFlows>>
  try {
    flows = await sessionFlows(session)
  } catch (error) {
    return [{ status: 'failed', what: 'flows', detail: firstLine(error) }]
  }
  const lines: DoctorLine[] = []
  const refContext = { environment: session.info, vars: session.environment.vars }
  for (const flow of flows.values()) {
    const refs: [string, SourceRef | CheckpointRef][] = [
      ...Object.entries(flow.sources),
      ...Object.entries(flow.checkpoints),
    ]
    for (const [key, ref] of refs) {
      try {
        const name = typeof ref.name === 'function' ? ref.name(refContext) : ref.name
        add(ref.adapter.scheme as Scheme, name, `flow ${flow.name}`)
      } catch (error) {
        lines.push({
          status: 'failed',
          what: `flow ${flow.name} ${key}`,
          detail: `its name couldn't be worked out: ${firstLine(error)}`,
        })
      }
    }
  }
  return lines
}

/** Roots a target may use and still be known before a run starts. */
const KNOWN_BEFORE_RUN = new Set(['vars', 'env', 'environment'])

/** The targets of the scenarios at `paths`: problems and skips are lines, the rest go to `add`. */
async function scenarioResources(
  session: Session,
  paths: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  add: (scheme: Scheme, name: string, from: string) => void,
): Promise<DoctorLine[]> {
  if (paths.length === 0) return []
  const files = await findScenarioFiles(paths, { cwd })
  if (files.length === 0) {
    return [{ status: 'failed', what: 'scenarios', detail: `none match ${paths.join(' ')}` }]
  }
  const lines: DoctorLine[] = []
  for (const file of files) {
    const shown = shownPath(session, file)
    const loaded = await loadScenarioFile(file)
    const problems = [...loaded.problems]
    if (loaded.scenario?.flow) {
      try {
        problems.push(...checkFlowNames(loaded.scenario, await sessionFlows(session)))
      } catch {
        // The flows line already says why they didn't load.
      }
    }
    for (const p of problems) {
      lines.push({
        status: 'failed',
        what: `scenario ${shownPath(session, p.file)}:${p.line}:${p.col}`,
        detail: p.message,
      })
    }
    const scenario = loaded.scenario
    if (!scenario || problems.length > 0) continue
    if (scenario.environments && !scenario.environments.includes(session.info.name)) {
      lines.push({
        status: 'skipped',
        what: `scenario ${shown}`,
        detail: `only for ${scenario.environments.join(', ')}`,
      })
      continue
    }
    lines.push(...scenarioTargets(session, scenario, shown, env, add))
  }
  return lines
}

function scenarioTargets(
  session: Session,
  scenario: LoadedScenario,
  shown: string,
  env: NodeJS.ProcessEnv,
  add: (scheme: Scheme, name: string, from: string) => void,
): DoctorLine[] {
  const lines: DoctorLine[] = []
  const scope: Scope = {
    dye: '',
    dyes: {},
    run: { id: '', short: '' },
    fixtures: {},
    steps: {},
    vars: { ...scenario.vars, ...session.environment.vars },
    env,
    environment: {
      name: session.info.name,
      region: session.info.region,
      accountId: session.info.accountId,
    },
  }
  for (const step of [...scenario.steps, ...scenario.cleanup]) {
    if (step.kind !== 'put' && step.kind !== 'reach' && step.kind !== 'never') continue
    const raw = String(step.fields[step.kind])
    const where = `${shown}:${step.at.line}`
    const late = referencesIn(raw).filter((r) => !KNOWN_BEFORE_RUN.has(r.root))
    if (late.length > 0) {
      lines.push({
        status: 'skipped',
        what: `${raw}`,
        detail: `uses \${${late[0]?.text}}, known only during a run (${where})`,
      })
      continue
    }
    try {
      const parsed = parseTarget(interpolateString(raw, scope))
      // A flow name: the flow's own resources are checked already.
      if (parsed) add(parsed.scheme, parsed.name, where)
    } catch (error) {
      lines.push({ status: 'failed', what: raw, detail: `${firstLine(error)} (${where})` })
    }
  }
  return lines
}
