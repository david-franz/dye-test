import type { Clock } from '../time/clock'

export interface Backoff {
  initialMs: number
  factor: number
  maxMs: number
}

export interface PollOptions {
  withinMs: number
  /** A fixed wait between attempts. When unset, `backoff` applies. */
  intervalMs?: number | undefined
  backoff: Backoff
  clock: Clock
  signal?: AbortSignal | undefined
  /** Errors that end polling at once instead of being retried, such as a permissions error. */
  fatal?: ((error: unknown) => boolean) | undefined
}

export interface PollSuccess<T> {
  value: T
  attempts: number
  /** When the passing attempt finished. */
  at: number
  /** Time since the previous attempt started: how precisely `at` is known. 0 on the first try. */
  precisionMs: number
}

/** Thrown when no attempt passed in time. Callers turn it into a user-facing error. */
export class PollTimeout extends Error {
  constructor(
    readonly attempts: number,
    readonly lastError: unknown,
    /** True when the last attempt was still running at the deadline. */
    readonly stillRunning: boolean,
  ) {
    super('poll timed out')
  }
}

/**
 * Calls `attempt` until it resolves, waiting between attempts (spec §7.7). The wait runs from the
 * end of one attempt to the start of the next, so attempts never overlap. A final attempt is made
 * at the deadline, and an attempt still running at the deadline counts as a timeout.
 */
export async function poll<T>(
  attempt: (n: number) => Promise<T> | T,
  options: PollOptions,
): Promise<PollSuccess<T>> {
  const { clock, signal } = options
  const deadline = clock.now() + options.withinMs
  let wait = options.intervalMs ?? options.backoff.initialMs
  let lastError: unknown
  let previousStart: number | undefined

  for (let n = 1; ; n++) {
    signal?.throwIfAborted()
    const started = clock.now()
    const outcome = await raceDeadline(attempt, n, deadline - started, clock, signal)
    if (outcome.kind === 'value') {
      return {
        value: outcome.value,
        attempts: n,
        at: clock.now(),
        precisionMs: previousStart === undefined ? 0 : started - previousStart,
      }
    }
    if (outcome.kind === 'deadline') throw new PollTimeout(n, lastError, true)
    if (options.fatal?.(outcome.error)) throw outcome.error
    lastError = outcome.error
    previousStart = started

    const now = clock.now()
    if (now >= deadline) throw new PollTimeout(n, lastError, false)
    await clock.sleep(Math.min(wait, deadline - now), signal)
    if (options.intervalMs === undefined) {
      wait = Math.min(Math.round(wait * options.backoff.factor), options.backoff.maxMs)
    }
  }
}

type Outcome<T> =
  | { kind: 'value'; value: T }
  | { kind: 'error'; error: unknown }
  | { kind: 'deadline' }

async function raceDeadline<T>(
  attempt: (n: number) => Promise<T> | T,
  n: number,
  remainingMs: number,
  clock: Clock,
  signal: AbortSignal | undefined,
): Promise<Outcome<T>> {
  const stop = new AbortController()
  const sleepSignal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal
  const deadline = clock.sleep(Math.max(0, remainingMs), sleepSignal).then(
    (): Outcome<T> => ({ kind: 'deadline' }),
    () => {
      // Aborted because the attempt finished (never settle), or because the run was aborted.
      if (signal?.aborted) throw signal.reason
      return new Promise<Outcome<T>>(() => {})
    },
  )
  const result = Promise.resolve()
    .then(() => attempt(n))
    .then(
      (value): Outcome<T> => ({ kind: 'value', value }),
      (error): Outcome<T> => ({ kind: 'error', error }),
    )
  try {
    return await Promise.race([result, deadline])
  } finally {
    stop.abort()
  }
}
