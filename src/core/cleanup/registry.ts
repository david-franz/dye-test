import { DEFAULTS } from '../defaults'
import { errorSummary } from '../errors'
import type { Clock } from '../time/clock'
import type { CleanupOutcome } from '../trace/format'

export interface CleanupEntry {
  label: string
  fn: () => unknown
}

export interface CleanupRunOptions {
  clock: Clock
  entryTimeoutMs?: number
  totalTimeoutMs?: number
}

/**
 * Teardown work for a run (spec §11.1): last in, first out; each entry has a timeout; one failure
 * doesn't stop the rest; once the total budget is spent, the remaining entries are skipped.
 */
export class CleanupRegistry {
  readonly #entries: CleanupEntry[] = []

  add(fn: () => unknown, label: string): void {
    this.#entries.push({ fn, label })
  }

  get size(): number {
    return this.#entries.length
  }

  async runAll(options: CleanupRunOptions): Promise<CleanupOutcome[]> {
    const { clock } = options
    const entryTimeout = options.entryTimeoutMs ?? DEFAULTS.cleanupEntryTimeoutMs
    const totalDeadline = clock.now() + (options.totalTimeoutMs ?? DEFAULTS.cleanupTotalTimeoutMs)
    const outcomes: CleanupOutcome[] = []

    while (this.#entries.length > 0) {
      const entry = this.#entries.pop()
      if (!entry) break
      const started = clock.now()
      const remaining = totalDeadline - started
      if (remaining <= 0) {
        outcomes.push({
          label: entry.label,
          status: 'skipped',
          durationMs: 0,
          error: 'cleanup time budget used up',
        })
        continue
      }
      const limit = Math.min(entryTimeout, remaining)
      const outcome = await runWithTimeout(entry.fn, limit, clock)
      outcomes.push({ label: entry.label, durationMs: clock.now() - started, ...outcome })
    }
    return outcomes
  }
}

async function runWithTimeout(
  fn: () => unknown,
  limitMs: number,
  clock: Clock,
): Promise<Pick<CleanupOutcome, 'status' | 'error'>> {
  const stop = new AbortController()
  const timeout = clock.sleep(limitMs, stop.signal).then(
    () => ({
      status: 'timeout' as const,
      error: `still running after ${Math.round(limitMs / 1000)}s`,
    }),
    () => new Promise<never>(() => {}),
  )
  const work = Promise.resolve()
    .then(fn)
    .then(
      () => ({ status: 'ok' as const }),
      (error: unknown) => ({ status: 'failed' as const, error: errorSummary(error) }),
    )
  try {
    return await Promise.race([work, timeout])
  } finally {
    stop.abort()
  }
}
