import { dirname, relative } from 'node:path'
import { checkpointFor } from '../aws/targets'
import type { CheckpointRef } from '../core/adapters'
import type { Fixture, FixtureContext, Json } from '../core/cleanup/fixture'
import { loadFixtureRegistry } from '../core/cleanup/fixture-registry'
import { type HttpCleanup, runHttpCleanup } from '../core/cleanup/http'
import type { LoadedConfig } from '../core/config/load'
import { DyeAssertionError, DyeConfigError, prefixMessage } from '../core/errors'
import type { Flow } from '../core/flow'
import { loadFlowRegistry } from '../core/flow-registry'
import { getPath } from '../core/match/path'
import { writeRunReport } from '../core/report/json'
import {
  executeRun,
  type RunInternals,
  type RunReport,
  reportOf,
  runInternals,
} from '../core/run/run'
import { runInitFor } from '../core/runs'
import type { Session } from '../core/session'
import { formatDuration, parseDuration } from '../core/time/duration'
import { parseTarget } from '../core/uri'
import { displayPath, type FixtureSpec, type LoadedScenario, type StepSpec } from './load'
import { type AnyRun, expectMatch, request, runStep, type StepEnv, send, toJson } from './steps'
import { interpolate, interpolateString, type Scope } from './template'

/**
 * Runs YAML scenarios on the run API (spec §3.2, §8). The order follows spec §7.2 and §11.1:
 * taps, fixtures, `cleanup:` steps registered, the steps, then `assert`.
 */

export interface InterpretDeps {
  /** TypeScript fixtures by name, for `use:` (the config's `fixtures` modules). */
  fixtures: () => Promise<ReadonlyMap<string, Fixture>>
  env: NodeJS.ProcessEnv
  /** Where the config is: `aws` steps look for SDK clients there first. */
  projectRoot: string
}

/** What a scenario's run returns: each step's result, by id. */
export interface ScenarioValue {
  steps: Record<string, unknown>
  fixtures: Record<string, unknown>
}

export async function interpret(
  run: AnyRun,
  scenario: LoadedScenario,
  deps: InterpretDeps,
): Promise<ScenarioValue> {
  const internals = runInternals(run)
  const fixtures: Record<string, unknown> = {}
  const steps: Record<string, unknown> = {}
  const scope = (): Scope => ({
    dye: run.dye,
    dyes: run.dyes,
    run: { id: run.id, short: run.short },
    fixtures,
    steps,
    vars: run.vars,
    env: deps.env,
    environment: {
      name: run.environment.name,
      region: run.environment.region,
      accountId: run.environment.accountId,
    },
  })
  const env: StepEnv = {
    run,
    internals,
    scope,
    dir: dirname(scenario.file),
    projectRoot: deps.projectRoot,
  }
  const where = (step: { id: string; at: { line: number; col: number } }, kind = 'step') =>
    `${kind} ${step.id} (${displayPath(scenario.file)}:${step.at.line}:${step.at.col})`

  // 1. SNS taps open before anything can produce their messages. Kinesis taps read from the past.
  const taps = new Map<string, CheckpointRef>()
  for (const step of scenario.steps) {
    if (step.kind !== 'reach' && step.kind !== 'never') continue
    try {
      const ref = tapFor(step, scope())
      if (ref) taps.set(ref.key, ref.ref)
    } catch (error) {
      throw prefixMessage(error, `${where(step)}: `)
    }
  }
  await Promise.all([...taps.values()].map((ref) => run.tap(ref)))

  // 2. Fixtures, in order; deleted last in, first out.
  for (const fixture of scenario.fixtures) {
    try {
      fixtures[fixture.id] = await createFixture(env, internals, fixture, deps, scope)
    } catch (error) {
      throw prefixMessage(error, `${where(fixture, 'fixture')}: `)
    }
  }

  // 3. cleanup: steps run after the steps' own cleanups and before fixture deletes, in file order.
  for (const step of [...scenario.cleanup].reverse()) {
    run.onCleanup(async () => {
      try {
        steps[step.id] = await runStep(env, step)
      } catch (error) {
        throw prefixMessage(error, `${where(step, 'cleanup step')}: `)
      }
    }, step.name ?? step.id)
  }

  // 4. The steps.
  for (const step of scenario.steps) {
    try {
      steps[step.id] = await runStep(env, step)
    } catch (error) {
      throw prefixMessage(error, `${where(step)}: `)
    }
  }

  // 5. Latency assertions (spec §8.5).
  for (const assertion of scenario.assert) {
    const span = run.trace.span(assertion.from, assertion.to)
    const measured = `latency ${assertion.from} → ${assertion.to} was ${span.approximate ? '~' : ''}${formatDuration(span.ms)}${span.precisionMs >= 100 ? ` ±${formatDuration(span.precisionMs)}` : ''}`
    const at = `(${displayPath(scenario.file)}:${assertion.at.line}:${assertion.at.col})`
    if (assertion.under !== undefined) {
      const limit = parseDuration(assertion.under, 'under')
      if (span.ms > limit) {
        throw new DyeAssertionError(`${measured}, over the ${formatDuration(limit)} limit ${at}`)
      }
    }
    if (assertion.warnOver !== undefined) {
      const limit = parseDuration(assertion.warnOver, 'warnOver')
      if (span.ms > limit) internals.warn(`${measured}, over ${formatDuration(limit)} ${at}`)
    }
  }
  return { steps, fixtures }
}

/** The SNS tap a reach or never step needs, keyed by what makes it a separate tap. */
function tapFor(step: StepSpec, scope: Scope): { key: string; ref: CheckpointRef } | undefined {
  const f = step.fields
  const target = interpolateString(String(f[step.kind]), scope)
  const parsed = parseTarget(target)
  if (parsed?.scheme !== 'sns' && parsed?.scheme !== 'eventbridge') return undefined
  const fields = {
    correlate: interpolate(f.correlate, scope) as string | undefined,
    ...(f.logs !== undefined ? { logs: interpolate(f.logs, scope) as string | string[] } : {}),
    ...(f.filter !== undefined
      ? { filter: interpolate(f.filter, scope) as 'none' | 'dye-prefix' }
      : {}),
    ...(f.decode !== undefined ? { decode: interpolate(f.decode, scope) as never } : {}),
  }
  const { correlate, ...rest } = fields
  return {
    key: JSON.stringify([target, fields]),
    ref: checkpointFor(parsed, { ...(correlate !== undefined ? { correlate } : {}), ...rest }),
  }
}

async function createFixture(
  env: StepEnv,
  internals: RunInternals,
  fixture: FixtureSpec,
  deps: InterpretDeps,
  scope: () => Scope,
): Promise<unknown> {
  const run = env.run
  if (fixture.kind === 'use') {
    const registry = await deps.fixtures()
    const found = registry.get(fixture.use)
    if (!found) {
      const names = [...registry.keys()]
      throw new DyeConfigError(
        `use: "${fixture.use}" isn't a fixture in the config's fixtures modules (${names.length > 0 ? names.join(', ') : "none; add them to the config's fixtures globs"}).`,
      )
    }
    const params = fixture.with !== undefined ? interpolate(fixture.with, scope()) : undefined
    return run.fixture(found, params, { id: fixture.id })
  }

  // Inline: create with a request; the delete is filled in once, then stored in the ledger as is.
  const deleteRequest = (data: unknown): HttpCleanup | undefined => {
    if (!fixture.delete) return undefined
    const own = { ...scope(), fixtures: { ...scope().fixtures, [fixture.id]: data } }
    return request({ scope: () => own }, fixture.delete)
  }
  let pending: HttpCleanup | undefined
  return internals.create({
    id: fixture.id,
    label: `create ${fixture.id}`,
    create: async () => {
      const req = request({ scope }, fixture.create)
      const response = await send(run, req)
      if (fixture.create.expect !== undefined) {
        expectMatch(
          interpolate(fixture.create.expect, scope()),
          response,
          `${req.method} ${req.target}`,
        )
      } else if (response.status >= 300) {
        throw new DyeAssertionError(
          `${req.method} ${req.target} answered ${response.status}, so the fixture wasn't created. Add expect: if that status is right.`,
        )
      }
      const data = fixture.data
        ? Object.fromEntries(
            Object.entries(fixture.data).map(([name, path]) => [name, getPath(response, path)]),
          )
        : response.body
      return toJson(data)
    },
    ledger: (data) => {
      pending = deleteRequest(data)
      return { kind: 'http', name: fixture.id, data: (pending ?? null) as unknown as Json }
    },
    ...(fixture.delete
      ? {
          delete: async (data: unknown) =>
            runHttpCleanup(
              fixtureContext(run, internals),
              pending ?? (deleteRequest(data) as HttpCleanup),
            ),
        }
      : {}),
  })
}

function fixtureContext(run: AnyRun, internals: RunInternals): FixtureContext {
  return {
    environment: run.environment,
    vars: run.vars,
    api: run.api,
    http: run.http,
    fetch: run.fetch,
    aws: run.aws,
    log: internals.adapterContext().log,
  }
}

export interface ScenarioOptions {
  /** `--var` values: they override the environment's and the scenario's own (spec §8.1). */
  vars?: Record<string, unknown>
  printTrace?: 'always' | 'failures'
  print?: (text: string) => void
  env?: NodeJS.ProcessEnv
  /** Aborts the run (Ctrl-C in the CLI); its cleanup still runs. */
  signal?: AbortSignal
  /** Writes the run's JSON report here (spec §14). */
  reportDir?: string
}

export interface ScenarioResult {
  scenario: LoadedScenario
  status: 'passed' | 'failed' | 'skipped'
  /** Why it was skipped. */
  reason?: string
  report?: RunReport
  /** Where the JSON report went. */
  reportFile?: string
  error?: unknown
  value?: ScenarioValue
}

// Keyed by config, not session: the config is loaded once per process, so flows checked before
// connecting (dye run validates first) are the ones the session's runs use.
const registries = new WeakMap<
  LoadedConfig,
  { flows?: Promise<Map<string, Flow>>; fixtures?: Promise<Map<string, Fixture>> }
>()

function cached(loaded: LoadedConfig) {
  let entry = registries.get(loaded)
  if (!entry) {
    entry = {}
    registries.set(loaded, entry)
  }
  return entry
}

/** The config's flows, loaded once from its `flows` globs. Needs no connection. */
export function configFlows(loaded: LoadedConfig): Promise<Map<string, Flow>> {
  const entry = cached(loaded)
  entry.flows ??= loadFlowRegistry(loaded.config.flows ?? [], loaded.root)
  return entry.flows
}

/** The session's flows: its config's. */
export function sessionFlows(session: Session): Promise<Map<string, Flow>> {
  return configFlows(session.loaded)
}

function sessionFixtures(session: Session): Promise<Map<string, Fixture>> {
  const entry = cached(session.loaded)
  entry.fixtures ??= loadFixtureRegistry(session.loaded.config.fixtures ?? [], session.loaded.root)
  return entry.fixtures
}

/** Runs one loaded scenario against a session, as `dye run` and `yamlSuite` do. */
export async function runScenario(
  session: Session,
  scenario: LoadedScenario,
  options: ScenarioOptions = {},
): Promise<ScenarioResult> {
  if (scenario.environments && !scenario.environments.includes(session.info.name)) {
    return {
      scenario,
      status: 'skipped',
      reason: `only for ${scenario.environments.join(', ')}; this is ${session.info.name}`,
    }
  }
  let flow: Flow | undefined
  if (scenario.flow) {
    flow = (await sessionFlows(session)).get(scenario.flow)
    if (!flow) {
      throw new DyeConfigError(
        `${displayPath(scenario.file)}: flow "${scenario.flow}" isn't one of the config's flows.`,
      )
    }
  }
  const init = runInitFor(session, {
    name: scenario.name,
    ...(flow ? { flow } : {}),
    ...(scenario.timeout !== undefined ? { timeout: scenario.timeout } : {}),
    ...(scenario.within !== undefined ? { within: scenario.within } : {}),
    ...(scenario.dyes ? { dyes: scenario.dyes } : {}),
    vars: { ...scenario.vars, ...session.environment.vars, ...options.vars },
  })
  let result: ScenarioResult
  try {
    const run = await executeRun(
      {
        ...init,
        ...(options.printTrace ? { printTrace: options.printTrace } : {}),
        ...(options.print ? { print: options.print } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (run) =>
        interpret(run as AnyRun, scenario, {
          fixtures: () => sessionFixtures(session),
          env: options.env ?? process.env,
          projectRoot: session.loaded.root,
        }),
    )
    result = { scenario, status: 'passed', report: run.report, value: run.value }
  } catch (error) {
    const report = reportOf(error)
    result = { scenario, status: 'failed', error, ...(report ? { report } : {}) }
  }
  if (options.reportDir && result.report) {
    result.reportFile = await writeRunReport(options.reportDir, result.report, {
      scenario: {
        name: scenario.name,
        file: relative(session.loaded.root, scenario.file) || scenario.file,
      },
      account: session.info.accountId,
      ...(session.loaded.config.report?.payloads
        ? { payloads: session.loaded.config.report.payloads }
        : {}),
    })
  }
  return result
}
