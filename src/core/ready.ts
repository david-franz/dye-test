import { createHttpClient, type HttpClient } from '../http/client'
import { createRunFetch } from '../http/fetch'
import type { ReadyCheck, ReadyContext } from './config/schema'
import { DEFAULTS } from './defaults'
import { DyeAssertionError, DyeConfigError, DyeNotReadyError, errorSummary } from './errors'
import { describeMismatches, findMismatches } from './match/matcher'
import { PollTimeout, poll } from './run/poll'
import { buildApis, type Session } from './session'
import { type Clock, systemClock } from './time/clock'
import { formatDuration, parseDuration } from './time/duration'

export interface ReadyResult {
  name: string
  attempts: number
  durationMs: number
}

const READY_DEFAULTS = { withinMs: 10 * 60_000, intervalMs: 5_000 }

/**
 * Runs the environment's readiness checks (spec §4.5), in order. Each is polled at a fixed interval
 * until it passes; one that never passes throws DyeNotReadyError.
 */
export async function runReadiness(
  session: Session,
  options: { clock?: Clock } = {},
): Promise<ReadyResult[]> {
  const checks = session.loaded.config.environments[session.info.name]?.ready ?? []
  if (checks.length === 0) return []
  const clock = options.clock ?? systemClock
  const ctx = readyContext(session)
  const results: ReadyResult[] = []
  for (const check of checks) {
    const withinMs =
      check.within !== undefined ? parseDuration(check.within, 'within') : READY_DEFAULTS.withinMs
    const intervalMs =
      check.interval !== undefined
        ? parseDuration(check.interval, 'interval')
        : READY_DEFAULTS.intervalMs
    const started = clock.now()
    try {
      const success = await poll(() => attempt(check, ctx), {
        withinMs,
        intervalMs,
        backoff: DEFAULTS.eventuallyBackoff,
        clock,
      })
      results.push({
        name: check.name,
        attempts: success.attempts,
        durationMs: clock.now() - started,
      })
    } catch (error) {
      if (!(error instanceof PollTimeout)) throw error
      throw new DyeNotReadyError(
        `Environment "${session.info.name}" isn't ready: "${check.name}" didn't pass within ${formatDuration(withinMs)} (${error.attempts} tries).\nlast error: ${errorSummary(error.lastError, 4)}`,
        {
          hint: 'Skip readiness checks with --skip-ready or DYE_SKIP_READY=1.',
          cause: error.lastError,
        },
      )
    }
  }
  return results
}

/** `ready: inventory is running this commit ✓ 42s` */
export function formatReadyResult(result: ReadyResult): string {
  const tries = result.attempts > 1 ? ` (${result.attempts} tries)` : ''
  return `ready: ${result.name} ✓ ${formatDuration(result.durationMs)}${tries}`
}

export function readinessSkipped(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['1', 'true', 'yes'].includes((env.DYE_SKIP_READY ?? '').toLowerCase())
}

const readiness = new WeakMap<Session, Promise<ReadyResult[]>>()

/** Runs readiness once per session (once per process, per environment). Honours DYE_SKIP_READY. */
export function ensureReady(
  session: Session,
  options: { clock?: Clock; env?: NodeJS.ProcessEnv } = {},
): Promise<ReadyResult[]> {
  if (readinessSkipped(options.env)) return Promise.resolve([])
  let pending = readiness.get(session)
  if (!pending) {
    pending = runReadiness(session, options.clock ? { clock: options.clock } : {})
    readiness.set(session, pending)
  }
  return pending
}

function readyContext(session: Session): ReadyContext {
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
  }
}

async function attempt(check: ReadyCheck, ctx: ReadyContext): Promise<void> {
  if ('check' in check) {
    await check.check(ctx)
    return
  }
  const [method = 'GET', path = '/'] = check.call.split(' ')
  let client = ctx.http
  if (check.api) {
    const found = ctx.api[check.api]
    if (!found) {
      throw new DyeConfigError(
        `Readiness check "${check.name}" uses api "${check.api}", which isn't in the config's apis.`,
      )
    }
    client = found
  }
  const response = await client.request({
    method,
    path,
    ...(check.headers ? { headers: check.headers } : {}),
  })
  const mismatches = findMismatches(check.expect, response)
  if (mismatches.length > 0) throw new DyeAssertionError(describeMismatches(mismatches))
}
