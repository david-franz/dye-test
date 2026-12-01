import { DyeError } from '../errors'
import type { Clock } from '../time/clock'

/** When the dye passed a point (spec §10). */
export interface Timestamp {
  ms: number
  /** `aws` for timestamps AWS assigned; `local` for this machine's clock. */
  clock: 'aws' | 'local'
  precisionMs: number
  /** Where the time came from, e.g. `sns.Timestamp` or `observed`. */
  source: string
}

export type TraceKind =
  | 'put'
  | 'reach'
  | 'never'
  | 'eventually'
  | 'step'
  | 'sleep'
  | 'fixture'
  | 'call'
  | 'ready'
  | 'tap'

export type TraceStatus = 'running' | 'ok' | 'failed' | 'timeout'

export interface TraceEntry {
  readonly id: string
  readonly kind: TraceKind
  label: string
  status: TraceStatus
  readonly startedAt: number
  endedAt?: number
  at?: Timestamp
  /** The upstream entry for deltas. Set only when declared (flows' `after`). */
  readonly after?: string
  detail: Record<string, unknown>
  /** First lines of the failure, for the trace output. */
  error?: string
}

export interface Span {
  ms: number
  /** True when the two timestamps come from different clocks. */
  approximate: boolean
  precisionMs: number
}

/** The per-run record of steps and checkpoints (spec §10). */
export class Trace {
  readonly #entries: TraceEntry[] = []
  readonly #clock: Clock

  constructor(clock: Clock) {
    this.#clock = clock
  }

  get entries(): readonly TraceEntry[] {
    return this.#entries
  }

  /** Starts an entry. Repeated ids get a suffix: `stock`, `stock#2`. */
  begin(kind: TraceKind, id: string, label: string, options: { after?: string } = {}): TraceEntry {
    let unique = id
    for (let n = 2; this.get(unique); n++) unique = `${id}#${n}`
    const entry: TraceEntry = {
      id: unique,
      kind,
      label,
      status: 'running',
      startedAt: this.#clock.now(),
      ...(options.after ? { after: options.after } : {}),
      detail: {},
    }
    this.#entries.push(entry)
    return entry
  }

  /** Marks an entry passed. Without `at`, the dye counts as having passed when it ended. */
  succeed(entry: TraceEntry, at?: Timestamp): void {
    entry.status = 'ok'
    entry.endedAt = this.#clock.now()
    entry.at = at ?? { ms: entry.endedAt, clock: 'local', precisionMs: 0, source: 'local' }
  }

  fail(entry: TraceEntry, message: string, status: 'failed' | 'timeout' = 'failed'): void {
    entry.status = status
    entry.endedAt = this.#clock.now()
    entry.error = message
  }

  get(id: string): TraceEntry | undefined {
    return this.#entries.find((entry) => entry.id === id)
  }

  /** Milliseconds from `a` to `b`. Throws if either entry is missing or wasn't reached. */
  between(a: string, b: string): number {
    return this.span(a, b).ms
  }

  span(a: string, b: string): Span {
    const from = this.#reached(a)
    const to = this.#reached(b)
    return {
      ms: to.ms - from.ms,
      approximate: from.clock !== to.clock,
      precisionMs: from.precisionMs + to.precisionMs,
    }
  }

  toJSON(): readonly TraceEntry[] {
    return this.#entries
  }

  #reached(id: string): Timestamp {
    const entry = this.get(id)
    if (!entry) {
      const known = this.#entries.map((e) => e.id).join(', ') || 'none'
      throw new DyeError('assertion', `The trace has no entry "${id}". Entries: ${known}.`)
    }
    if (!entry.at) throw new DyeError('assertion', `"${id}" was never reached, so it has no time.`)
    return entry.at
  }
}
