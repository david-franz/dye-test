import { formatBanner, type SessionCache } from '../../core/session'
import { formatSweep, type SweepDeps, sweep } from '../../core/sweep'
import { parseDuration } from '../../core/time/duration'
import type { CliIo } from '../io'
import { type GlobalOptions, sessionRequest } from './env'

export interface SweepCommandOptions {
  dryRun?: boolean
  olderThan?: string
  allOwners?: boolean
  tapsOnly?: boolean
  ledgerOnly?: boolean
}

/** `dye sweep` (spec §13.4): removes stale taps and replays cleanups from dead runs. */
export async function sweepCommand(
  options: SweepCommandOptions,
  sessions: SessionCache,
  io: CliIo,
  globals: GlobalOptions,
  deps: SweepDeps,
): Promise<void> {
  const olderThanMs =
    options.olderThan !== undefined ? parseDuration(options.olderThan, '--older-than') : undefined
  const session = await sessions.get(sessionRequest(globals))
  io.out(formatBanner(session))
  const report = await sweep(session, deps, {
    dryRun: options.dryRun ?? false,
    ...(olderThanMs !== undefined ? { olderThanMs } : {}),
    allOwners: options.allOwners ?? false,
    tapsOnly: options.tapsOnly ?? false,
    ledgerOnly: options.ledgerOnly ?? false,
  })
  for (const line of formatSweep(report)) io.out(line)
  const failed =
    report.taps.some((a) => a.status === 'failed') ||
    report.ledgers.some((l) => l.status === 'partly replayed')
  if (failed) io.setExitCode(1)
}
