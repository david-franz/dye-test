import { join } from 'node:path'
import { createHttpClient, type HttpClient } from '../http/client'
import { createRunFetch } from '../http/fetch'
import type { AdapterContext, CleanupDescriptor, Resolved, TapCheckpoint } from './adapters'
import type { FixtureContext } from './cleanup/fixture'
import { loadFixtureRegistry } from './cleanup/fixture-registry'
import { runHttpCleanup } from './cleanup/http'
import {
  findStaleLedgers,
  type LedgerFile,
  mergeLedgers,
  type ReplayResult,
  readSharedLedgers,
  replayLedger,
} from './cleanup/ledger'
import { dyeDir } from './config/local'
import { DEFAULTS } from './defaults'
import { DyeConfigError, errorSummary } from './errors'
import { loadFlowRegistry } from './flow-registry'
import { sharedLedgerStore } from './runs'
import { buildApis, type Session } from './session'
import { heldByLiveProcess, sweepLocks } from './taps/locks'
import { locksDir } from './taps/paths'
import { tapHostContext, tapSettings } from './taps/session'
import type { SweepAction, TapAdapter, TapHostContext } from './taps/types'
import { systemClock } from './time/clock'
import { parseDuration } from './time/duration'

export interface SweepOptions {
  dryRun?: boolean
  /** Overrides `taps.maxIdle` for taps and `sweep.maxAge` for ledgers. */
  olderThanMs?: number
  allOwners?: boolean
  tapsOnly?: boolean
  ledgerOnly?: boolean
}

export interface SweepDeps {
  /** The tap adapters whose resources to sweep (src/aws/taps.ts). */
  tapAdapters: readonly TapAdapter[]
  /** Replays `aws` ledger entries (src/aws/replay.ts). */
  replayer: (ctx: AdapterContext) => (descriptor: CleanupDescriptor) => Promise<void>
  env?: NodeJS.ProcessEnv
}

export interface LedgerSweep {
  runId: string
  file: string
  pending: number
  status: 'replayed' | 'would replay' | 'partly replayed'
  results: ReplayResult[]
}

export interface SweepReport {
  taps: SweepAction[]
  ledgers: LedgerSweep[]
  locks: string[]
  dryRun: boolean
}

/** The context fixture deletes get when sweep replays them: the session's, with no run. */
export function fixtureContext(session: Session): FixtureContext {
  const specs = buildApis(session.loaded.config, session)
  const api: Record<string, HttpClient> = {}
  for (const [name, spec] of Object.entries(specs)) api[name] = createHttpClient(spec)
  return {
    environment: session.info,
    vars: session.environment.vars,
    api,
    http: createHttpClient(),
    fetch: createRunFetch({
      apis: Object.fromEntries(
        Object.entries(specs).flatMap(([name, spec]) =>
          spec.baseUrl ? [[name, { ...spec, baseUrl: spec.baseUrl }]] : [],
        ),
      ),
    }),
    aws: { config: session.connection.awsConfig },
    log: session.log,
  }
}

/**
 * `dye sweep` (spec §11.3): stale taps and their orphaned subscriptions, ledgers of runs that died,
 * and lock files of dead processes. Never another owner's resources unless `allOwners` (R8), and
 * then only with an explicit age.
 */
export async function sweep(
  session: Session,
  deps: SweepDeps,
  options: SweepOptions = {},
): Promise<SweepReport> {
  if (options.allOwners && options.olderThanMs === undefined) {
    throw new DyeConfigError(
      '--all-owners needs --older-than, so other people’s live taps are safe.',
    )
  }
  if (options.tapsOnly && options.ledgerOnly) {
    throw new DyeConfigError('--taps-only and --ledger-only together would sweep nothing.')
  }
  const dryRun = options.dryRun ?? false
  const report: SweepReport = { taps: [], ledgers: [], locks: [], dryRun }
  const locks = locksDir(deps.env)

  if (!options.ledgerOnly) {
    const ctx = sweepContext(session)
    const targets = await flowTargets(session, ctx)
    const olderThanMs = options.olderThanMs ?? tapSettings(session).maxIdleMs
    for (const adapter of deps.tapAdapters) {
      if (!adapter.sweep) continue
      report.taps.push(
        ...(await adapter.sweep(ctx, {
          owner: session.owner,
          allOwners: options.allOwners ?? false,
          olderThanMs,
          dryRun,
          targets,
          held: (name) => heldByLiveProcess(locks, name),
        })),
      )
    }
    report.locks = await sweepLocks(locks, { dryRun })
  }

  if (!options.tapsOnly) report.ledgers = await sweepLedgers(session, deps, options, dryRun)
  return report
}

async function sweepLedgers(
  session: Session,
  deps: SweepDeps,
  options: SweepOptions,
  dryRun: boolean,
): Promise<LedgerSweep[]> {
  const { config } = session.loaded
  const maxAge =
    options.olderThanMs ??
    (config.sweep?.maxAge !== undefined
      ? parseDuration(config.sweep.maxAge, 'sweep.maxAge')
      : DEFAULTS.ledgerMaxAgeMs)
  const ledgers = (await staleLedgers(session, maxAge)).filter(
    (ledger) =>
      options.allOwners ||
      ledger.pending.every(
        (entry) => entry.owner === session.owner && entry.environment === session.info.name,
      ),
  )
  if (ledgers.length === 0) return []
  if (dryRun) {
    return ledgers.map((ledger) => ({
      runId: ledger.runId,
      file: ledger.file,
      pending: ledger.pending.length,
      status: 'would replay' as const,
      results: [],
    }))
  }
  const registry = await loadFixtureRegistry(config.fixtures ?? [], session.loaded.root)
  const context = fixtureContext(session)
  const aws = deps.replayer(sweepContext(session))
  const out: LedgerSweep[] = []
  for (const ledger of ledgers) {
    const results = await replayLedger(ledger, {
      registry,
      context,
      aws,
      http: (request) => runHttpCleanup(context, request),
    })
    out.push({
      runId: ledger.runId,
      file: ledger.file,
      pending: ledger.pending.length,
      status: results.every((r) => r.status === 'ok') ? 'replayed' : 'partly replayed',
      results,
    })
  }
  return out
}

/**
 * Dead runs' ledgers: this machine's, and with `ledger.s3` the shared store's too (spec §11.2). A
 * run in both is one ledger, replayed from here and recorded in both places.
 */
async function staleLedgers(session: Session, maxAgeMs: number): Promise<LedgerFile[]> {
  const local = await findStaleLedgers(join(dyeDir(session.loaded.root), 'ledger'), {
    olderThanMs: maxAgeMs,
  })
  const store = sharedLedgerStore(session)
  if (!store) return local
  const now = Date.now()
  const byRun = new Map(local.map((ledger) => [ledger.runId, ledger]))
  for (const shared of await readSharedLedgers(store)) {
    if (shared.pending.length === 0 || now - shared.createdAt < maxAgeMs) continue
    const here = byRun.get(shared.runId)
    byRun.set(shared.runId, here ? mergeLedgers(here, shared) : shared)
  }
  return [...byRun.values()].sort((a, b) => a.createdAt - b.createdAt)
}

/** A tap host context for sweeping, with no host behind it. */
function sweepContext(session: Session): TapHostContext {
  return {
    ...tapHostContext(session, systemClock),
    since: () => Date.now(),
    claim: async () => {
      throw new DyeConfigError("Sweep doesn't open taps.")
    },
  }
}

/** The resources the config's flows tap, so sweep can check them for orphaned subscriptions. */
async function flowTargets(session: Session, ctx: TapHostContext): Promise<Resolved[]> {
  const patterns = session.loaded.config.flows ?? []
  if (patterns.length === 0) return []
  const targets: Resolved[] = []
  try {
    const flows = await loadFlowRegistry(patterns, session.loaded.root)
    for (const flow of flows.values()) {
      for (const ref of Object.values(flow.checkpoints)) {
        if (ref.checkpoint.kind !== 'tap') continue
        const name =
          typeof ref.name === 'function'
            ? ref.name({ environment: session.info, vars: session.environment.vars })
            : ref.name
        targets.push(await (ref.checkpoint as TapCheckpoint).adapter.resolve(ctx, name))
      }
    }
  } catch (error) {
    session.log.warn(`sweep couldn't read the config's flows: ${errorSummary(error)}`)
  }
  return targets
}

/**
 * The automatic sweep at startup (spec §11.3), per `sweep.auto`: `taps` (the default) removes your
 * own stale taps, `all` also replays your own dead runs' ledgers, `off` does nothing. Taps are only
 * swept where the environment allows `createTaps`: elsewhere dye-test made none, and the role may
 * not be allowed to list queues. Problems are warnings: they never stop a test run.
 */
export async function autoSweep(
  session: Session,
  deps: SweepDeps,
): Promise<SweepReport | undefined> {
  const mode = session.loaded.config.sweep?.auto ?? 'taps'
  const taps = session.environment.createTaps
  if (mode === 'off' || (mode === 'taps' && !taps)) return undefined
  try {
    return await sweep(session, deps, taps ? { tapsOnly: mode === 'taps' } : { ledgerOnly: true })
  } catch (error) {
    session.log.warn(`automatic sweep failed: ${errorSummary(error)}`)
    return undefined
  }
}

/** One line per thing swept, for the CLI. */
export function formatSweep(report: SweepReport): string[] {
  const lines: string[] = []
  for (const action of report.taps) {
    const what = action.kind === 'tap' ? `tap ${action.name}` : `subscription ${action.name}`
    lines.push(
      `${action.status.padEnd(12)} ${what} (${action.reason})${action.error ? `: ${action.error}` : ''}`,
    )
  }
  for (const ledger of report.ledgers) {
    const failed = ledger.results.filter((r) => r.status !== 'ok')
    lines.push(
      `${ledger.status.padEnd(12)} ledger of run ${ledger.runId} (${ledger.pending} ${ledger.pending === 1 ? 'entry' : 'entries'})`,
    )
    for (const result of failed) {
      lines.push(
        `             ${result.entry.name}: ${result.status}${result.error ? `, ${result.error}` : ''}`,
      )
    }
  }
  for (const lock of report.locks) {
    lines.push(`${(report.dryRun ? 'would remove' : 'removed').padEnd(12)} stale lock ${lock}`)
  }
  if (lines.length === 0) lines.push('nothing to sweep')
  return lines
}
