import { createAdapterContext } from '../adapters'
import { DEFAULTS } from '../defaults'
import type { Session } from '../session'
import { type Clock, systemClock } from '../time/clock'
import { parseDuration } from '../time/duration'
import { type HostContextBase, TapHost } from './host'
import { claimSlot } from './locks'
import { hostTag, locksDir } from './paths'

/** The tap settings a session's config gives, with the defaults (spec §4.2, §17). */
export function tapSettings(session: Session): {
  warmupMs: number
  pollIntervalMs: number
  logsPollIntervalMs: number
  maxIdleMs: number
} {
  const taps = session.loaded.config.taps ?? {}
  const emulator = session.environment.kind !== 'aws'
  return {
    warmupMs:
      taps.warmup !== undefined
        ? parseDuration(taps.warmup, 'taps.warmup')
        : emulator
          ? DEFAULTS.taps.emulatorWarmupMs
          : DEFAULTS.taps.warmupMs,
    pollIntervalMs:
      taps.kinesisPollInterval !== undefined
        ? parseDuration(taps.kinesisPollInterval, 'taps.kinesisPollInterval')
        : DEFAULTS.taps.kinesisPollIntervalMs,
    logsPollIntervalMs:
      taps.logsPollInterval !== undefined
        ? parseDuration(taps.logsPollInterval, 'taps.logsPollInterval')
        : DEFAULTS.taps.logsPollIntervalMs,
    maxIdleMs:
      taps.maxIdle !== undefined
        ? parseDuration(taps.maxIdle, 'taps.maxIdle')
        : DEFAULTS.taps.maxIdleMs,
  }
}

/** What a session's tap adapters get, less what the host adds. */
export function tapHostContext(session: Session, clock: Clock = systemClock): HostContextBase {
  const settings = tapSettings(session)
  return {
    ...createAdapterContext({
      environment: session.info,
      vars: session.environment.vars,
      awsConfig: session.connection.awsConfig,
      session: session.adapters,
      log: session.log,
      clock,
    }),
    owner: session.owner,
    hostTag: hostTag(),
    createTaps: session.environment.createTaps,
    warmupMs: settings.warmupMs,
    pollIntervalMs: settings.pollIntervalMs,
    logsPollIntervalMs: settings.logsPollIntervalMs,
    heartbeatMs: DEFAULTS.taps.heartbeatMs,
    leadMs: DEFAULTS.taps.leadMs,
  }
}

/** An in-process tap host for a session (spec §9.1). */
export function createTapHost(
  session: Session,
  options: { clock?: Clock; env?: NodeJS.ProcessEnv } = {},
): TapHost {
  const clock = options.clock ?? systemClock
  const dir = locksDir(options.env)
  return new TapHost({
    context: tapHostContext(session, clock),
    claim: (base) => claimSlot(dir, base),
    clock,
    limits: { maxCount: DEFAULTS.taps.ringMaxCount, maxAgeMs: DEFAULTS.taps.ringMaxAgeMs },
  })
}
