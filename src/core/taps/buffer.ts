import { getPath } from '../match/path'
import type { TapObservation } from './types'

export interface BufferEntry {
  seq: number
  observation: TapObservation
  duplicates: number
  /** Runs that registered a value this observation carries. Pinned entries outlive the ring. */
  pins: Set<string>
  inRing: boolean
}

export interface BufferLimits {
  maxCount: number
  maxAgeMs: number
}

/** The value at a correlate path, as compared: strings and numbers as strings (spec §7.5). */
export function correlationValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return undefined
}

/** True for an observation in a run's window, by AWS time or by when it was seen. */
export function inWindow(observation: TapObservation, windowStart: number): boolean {
  return observation.at.ms >= windowStart || observation.observedAt >= windowStart
}

/**
 * One tap's observations (spec §9.1):
 * - a ring of recent observations (2 minutes or 5,000 by default), for late registration and
 *   near misses;
 * - an index by (correlate path, value) for the values live runs registered;
 * - pins, so an observation a run is waiting on outlives the ring;
 * - duplicate detection by observation key.
 */
export class TapBuffer {
  readonly #limits: BufferLimits
  readonly #now: () => number
  #seq = 0
  readonly #ring: BufferEntry[] = []
  readonly #entries = new Map<number, BufferEntry>()
  readonly #byKey = new Map<string, BufferEntry>()
  /** path → value → sequence numbers, ascending. */
  readonly #index = new Map<string, Map<string, number[]>>()
  /** path → value → runs that registered it. */
  readonly #registrations = new Map<string, Map<string, Set<string>>>()
  readonly #listeners = new Set<(entry: BufferEntry, indexed: boolean) => void>()

  constructor(limits: BufferLimits, now: () => number) {
    this.#limits = limits
    this.#now = now
  }

  get size(): number {
    return this.#entries.size
  }

  get lastSeq(): number {
    return this.#seq
  }

  /** Adds an observation. A redelivery increases the original's duplicate count instead. */
  add(observation: TapObservation): BufferEntry | undefined {
    const existing = this.#byKey.get(observation.key)
    if (existing) {
      existing.duplicates++
      return undefined
    }
    const entry: BufferEntry = {
      seq: ++this.#seq,
      observation,
      duplicates: 0,
      pins: new Set(),
      inRing: true,
    }
    this.#entries.set(entry.seq, entry)
    this.#byKey.set(observation.key, entry)
    this.#ring.push(entry)
    const indexed = this.#indexEntry(entry)
    this.#evict()
    for (const listener of this.#listeners) listener(entry, indexed)
    return entry
  }

  /** Calls `listener` for every new entry; `indexed` is true when a registered value matched. */
  onAdd(listener: (entry: BufferEntry, indexed: boolean) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** Registers a value for a run, indexing what the ring already holds. */
  register(runId: string, path: string, value: string): void {
    let values = this.#registrations.get(path)
    if (!values) {
      values = new Map()
      this.#registrations.set(path, values)
    }
    let runs = values.get(value)
    const fresh = !runs
    if (!runs) {
      runs = new Set()
      values.set(value, runs)
    }
    runs.add(runId)
    if (fresh) {
      // A late registration, e.g. a value taken from an earlier step: rescan what's buffered.
      const seqs: number[] = []
      for (const entry of this.#entries.values()) {
        if (correlationValue(getPath(entry.observation, path)) === value) seqs.push(entry.seq)
      }
      this.#indexFor(path).set(value, seqs)
    }
    for (const seq of this.#indexFor(path).get(value) ?? []) this.#entries.get(seq)?.pins.add(runId)
  }

  /** Drops a run's registrations and unpins what it held. */
  unregister(runId: string): void {
    for (const [path, values] of this.#registrations) {
      for (const [value, runs] of values) {
        if (!runs.delete(runId)) continue
        const seqs = this.#index.get(path)?.get(value) ?? []
        for (const seq of seqs) {
          const entry = this.#entries.get(seq)
          if (!entry) continue
          entry.pins.delete(runId)
          if (entry.pins.size === 0 && !entry.inRing) this.#drop(entry)
        }
        if (runs.size === 0) {
          values.delete(value)
          this.#index.get(path)?.delete(value)
        }
      }
      if (values.size === 0) {
        this.#registrations.delete(path)
        this.#index.delete(path)
      }
    }
  }

  /** Registered observations with `value` at `path`, after `afterSeq`, in the window. */
  correlated(path: string, value: string, afterSeq: number, windowStart: number): BufferEntry[] {
    const seqs = this.#index.get(path)?.get(value) ?? []
    const out: BufferEntry[] = []
    for (const seq of seqs) {
      if (seq <= afterSeq) continue
      const entry = this.#entries.get(seq)
      if (entry && inWindow(entry.observation, windowStart)) out.push(entry)
    }
    return out
  }

  /** Everything held from the window on: the ring plus pinned entries. */
  window(windowStart: number): BufferEntry[] {
    return [...this.#entries.values()].filter((e) => inWindow(e.observation, windowStart))
  }

  /** Entries after `afterSeq`, for `dye tail`. */
  since(afterSeq: number): BufferEntry[] {
    return [...this.#entries.values()].filter((e) => e.seq > afterSeq)
  }

  #indexFor(path: string): Map<string, number[]> {
    let values = this.#index.get(path)
    if (!values) {
      values = new Map()
      this.#index.set(path, values)
    }
    return values
  }

  #indexEntry(entry: BufferEntry): boolean {
    let indexed = false
    for (const [path, values] of this.#registrations) {
      const value = correlationValue(getPath(entry.observation, path))
      if (value === undefined) continue
      const runs = values.get(value)
      if (!runs) continue
      this.#indexFor(path).get(value)?.push(entry.seq)
      for (const run of runs) entry.pins.add(run)
      indexed = true
    }
    return indexed
  }

  #evict(): void {
    const oldest = this.#now() - this.#limits.maxAgeMs
    while (this.#ring.length > 0) {
      const head = this.#ring[0]
      if (!head) break
      const tooMany = this.#ring.length > this.#limits.maxCount
      if (!tooMany && head.observation.observedAt >= oldest) break
      this.#ring.shift()
      head.inRing = false
      if (head.pins.size === 0) this.#drop(head)
    }
  }

  #drop(entry: BufferEntry): void {
    this.#entries.delete(entry.seq)
    if (this.#byKey.get(entry.observation.key) === entry) this.#byKey.delete(entry.observation.key)
  }
}
