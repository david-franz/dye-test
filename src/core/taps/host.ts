import type { Decode } from '../adapters'
import { DyeTapError, errorSummary } from '../errors'
import type { Clock } from '../time/clock'
import {
  type BufferEntry,
  type BufferLimits,
  CONTAINS,
  correlates,
  normalizeCorrelate,
  TapBuffer,
} from './buffer'
import { combineHandles, describeRoutes, fallbackCaveats, whyNotDirect } from './fallback'
import { dyeElsewhere } from './near-miss'
import type {
  DiagnoseQuery,
  SlotLease,
  TapAdapter,
  TapDiagnosis,
  TapFallback,
  TapHandle,
  TapHint,
  TapHostContext,
  TapInfo,
  TapObservation,
  TapService,
  TapSpec,
  WaitQuery,
  WaitResult,
} from './types'

/** The context a host gives its adapters, less what the host supplies itself. */
export type HostContextBase = Omit<TapHostContext, 'since' | 'claim'>

export interface TapHostOptions {
  context: HostContextBase
  /** Claims a lock-file slot (spec §9.3). */
  claim: (base: string) => Promise<SlotLease>
  clock: Clock
  limits?: Partial<BufferLimits>
}

interface TapState {
  id: string
  label: string
  handle: TapHandle
  buffer: TapBuffer
  /** The values last passed to `handle.watch`, joined, to call it only on a change. */
  watched: string
  /** Watched through logs instead (spec §9.9). */
  via?: string
  caveats?: readonly string[]
}

interface Waiter {
  tapId: string
  path: string
  value: string
  wake: () => void
}

const DEFAULT_LIMITS: BufferLimits = { maxCount: 5_000, maxAgeMs: 120_000 }

/** R9: a tap that would create resources, in an environment that doesn't allow it. */
function refuseCreate(adapter: TapAdapter, spec: TapSpec, context: TapHostContext): DyeTapError {
  return new DyeTapError(
    `Watching ${spec.service} ${spec.target.name} needs ${adapter.creates}, and dye-test doesn't create anything in environment "${context.environment.name}" (createTaps is off).`,
    {
      hint: 'To let dye-test create its own dyetest-* tap resources there, set createTaps: true on the environment.',
    },
  )
}

/** Function decodes can't be compared, so each one gets its own tap. */
const decodeIds = new WeakMap<object, number>()
let nextDecodeId = 0
function decodeKey(decode: Decode | undefined): string {
  if (decode === undefined) return 'auto'
  if (typeof decode === 'string') return decode
  let id = decodeIds.get(decode)
  if (id === undefined) {
    id = ++nextDecodeId
    decodeIds.set(decode, id)
  }
  return `fn${id}`
}

/**
 * Owns taps and the observations they see (spec §9.1). Runs in each test process, in the CLI, or
 * in the broker for a whole test-runner invocation. Taps are opened on request and shared by every
 * run the host serves; readers pause while no run is active.
 */
export class TapHost implements TapService {
  readonly #context: TapHostContext
  readonly #clock: Clock
  readonly #limits: BufferLimits
  readonly #taps = new Map<string, Promise<TapState>>()
  readonly #byId = new Map<string, TapState>()
  readonly #runs = new Map<string, { startedAt: number; taps: Set<string> }>()
  readonly #waiters = new Set<Waiter>()
  #count = 0
  #closed = false

  constructor(options: TapHostOptions) {
    this.#clock = options.clock
    this.#limits = { ...DEFAULT_LIMITS, ...options.limits }
    this.#context = {
      ...options.context,
      since: () => this.since(),
      claim: options.claim,
    }
  }

  /** Where readers that read from the past start: the lead before the earliest active run. */
  since(): number {
    const starts = [...this.#runs.values()].map((r) => r.startedAt)
    const earliest = starts.length > 0 ? Math.min(...starts) : this.#clock.now()
    return earliest - this.#context.leadMs
  }

  get activeRuns(): number {
    return this.#runs.size
  }

  async open(adapter: TapAdapter, spec: TapSpec): Promise<TapInfo> {
    if (this.#closed) throw new DyeTapError('The tap host is closed.')
    // Direct, or through the consumers' logs when this tap can't open here (spec §9.9).
    const direct = !adapter.logsOnly && (!adapter.creates || this.#context.createTaps)
    if (!direct && !adapter.fallback) throw refuseCreate(adapter, spec, this.#context)
    const identity = [
      direct ? 'direct' : 'logs',
      adapter.service,
      adapter.identity(spec.target, spec.options),
      decodeKey(spec.options.decode),
      ...(spec.options.logs ?? []),
    ].join('|')
    let pending = this.#taps.get(identity)
    if (!pending) {
      pending = direct ? this.#create(adapter, spec) : this.#createFallback(adapter, spec)
      this.#taps.set(identity, pending)
      pending.catch(() => this.#taps.delete(identity))
    }
    return this.#info(await pending)
  }

  async #create(adapter: TapAdapter, spec: TapSpec): Promise<TapState> {
    const id = `t${++this.#count}`
    const buffer = new TapBuffer(this.#limits, () => this.#clock.now())
    buffer.onAdd((entry, indexed) => {
      if (indexed) this.#wake(id, entry)
    })
    let handle: TapHandle
    try {
      handle = await adapter.open(this.#context, spec.target, spec.options, (observation) => {
        buffer.add(observation)
      })
    } catch (error) {
      if (error instanceof DyeTapError) throw error
      throw new DyeTapError(
        `Couldn't open a tap on ${spec.service} ${spec.target.name}: ${errorSummary(error, 3)}`,
        { cause: error },
      )
    }
    const state: TapState = {
      id,
      label: `${spec.service} ${spec.target.name}`,
      handle,
      buffer,
      watched: '',
    }
    this.#byId.set(id, state)
    if (this.#runs.size === 0) handle.pause()
    return state
  }

  /** Watches a checkpoint through its consumers' logs, when its own tap can't open (spec §9.9). */
  async #createFallback(adapter: TapAdapter, spec: TapSpec): Promise<TapState> {
    const label = `${spec.service} ${spec.target.name}`
    const find = adapter.fallback as NonNullable<TapAdapter['fallback']>
    let fallback: TapFallback
    try {
      fallback = await find(this.#context, spec.target, spec.options)
    } catch (error) {
      throw new DyeTapError(
        `Couldn't find the logs that see ${label} (${whyNotDirect(adapter)}): ${errorSummary(error, 3)}`,
        { cause: error },
      )
    }
    if (fallback.routes.length === 0) {
      const unseen = fallback.unseen.length > 0 ? ` (not seen: ${fallback.unseen.join('; ')})` : ''
      throw new DyeTapError(
        `dye-test can't watch ${label} here: ${whyNotDirect(adapter)}, and it found no consumer whose logs see it${unseen}.`,
        {
          hint: `Name the log groups that see it with logs: on the checkpoint${adapter.creates ? ', or set createTaps: true on the environment' : ''}.`,
        },
      )
    }
    const id = `t${++this.#count}`
    const buffer = new TapBuffer(this.#limits, () => this.#clock.now())
    buffer.onAdd((entry, indexed) => {
      if (indexed) this.#wake(id, entry)
    })
    const handles: TapHandle[] = []
    try {
      for (const route of fallback.routes) {
        const sink = (observation: TapObservation) => {
          buffer.add(observation)
        }
        handles.push(
          await fallback.adapter.open(this.#context, route.target, fallback.options, sink),
        )
      }
    } catch (error) {
      await Promise.allSettled(handles.map((h) => h.release()))
      throw new DyeTapError(`Couldn't open the logs that see ${label}: ${errorSummary(error, 3)}`, {
        cause: error,
      })
    }
    const via = describeRoutes(fallback)
    const caveats = fallbackCaveats(fallback)
    this.#context.log.warn(
      `${label} is watched through ${via}, because ${whyNotDirect(adapter)}. Caveats: ${caveats.join('; ')}.`,
    )
    const state: TapState = {
      id,
      label: `${label} (via logs)`,
      handle: combineHandles(handles),
      buffer,
      watched: '',
      via,
      caveats,
    }
    this.#byId.set(id, state)
    if (this.#runs.size === 0) state.handle.pause()
    return state
  }

  async include(tapId: string, hint: TapHint): Promise<TapInfo> {
    const state = this.#tap(tapId)
    await state.handle.include?.(hint)
    return this.#info(state)
  }

  async info(tapId: string): Promise<TapInfo> {
    return this.#info(this.#tap(tapId))
  }

  async begin(run: { runId: string; startedAt: number }): Promise<void> {
    const wasIdle = this.#runs.size === 0
    const existing = this.#runs.get(run.runId)
    this.#runs.set(run.runId, { startedAt: run.startedAt, taps: existing?.taps ?? new Set() })
    if (wasIdle) for (const state of this.#byId.values()) state.handle.resume()
  }

  async wait(request: WaitQuery, signal?: AbortSignal): Promise<WaitResult> {
    const query = { ...request, path: normalizeCorrelate(request.path) }
    const state = this.#tap(query.tapId)
    const run = this.#runs.get(query.runId)
    if (!run) throw new DyeTapError(`Run ${query.runId} isn't registered with the tap host.`)
    run.taps.add(state.id)
    state.buffer.register(query.runId, query.path, query.value)
    this.#watch(state)

    const collect = (): WaitResult => {
      const entries = state.buffer.correlated(
        query.path,
        query.value,
        query.afterSeq,
        query.windowStart,
      )
      return {
        items: entries.map((e) => ({
          seq: e.seq,
          observation: e.observation,
          duplicates: e.duplicates,
        })),
        cursor: entries.reduce((max, e) => Math.max(max, e.seq), query.afterSeq),
      }
    }
    const ready = collect()
    const remaining = query.deadline - this.#clock.now()
    if (ready.items.length > 0 || remaining <= 0) return ready

    const stop = new AbortController()
    const waiter: Waiter = {
      tapId: state.id,
      path: query.path,
      value: query.value,
      wake: () => stop.abort(),
    }
    this.#waiters.add(waiter)
    try {
      const sleepSignal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal
      await this.#clock.sleep(remaining, sleepSignal).catch(() => {
        if (signal?.aborted) throw signal.reason
      })
    } finally {
      this.#waiters.delete(waiter)
    }
    return collect()
  }

  async diagnose(request: DiagnoseQuery): Promise<TapDiagnosis> {
    const query = { ...request, path: normalizeCorrelate(request.path) }
    const state = this.#tap(query.tapId)
    const observations = state.buffer.window(query.windowStart).map((e) => e.observation)
    const correlated = state.buffer.correlated(query.path, query.value, 0, query.windowStart)
    return {
      createdAt: state.handle.createdAt,
      coversFrom: state.handle.coversFrom(),
      seen: observations.length,
      correlated: correlated.length,
      // With `contains`, a dye anywhere in the body already correlates.
      elsewhere: query.path === CONTAINS ? [] : dyeElsewhere(observations, query.dyes, query.path),
      stats: state.handle.stats(),
    }
  }

  async end(runId: string): Promise<void> {
    const run = this.#runs.get(runId)
    if (!run) return
    this.#runs.delete(runId)
    for (const tapId of run.taps) {
      const state = this.#byId.get(tapId)
      if (!state) continue
      state.buffer.unregister(runId)
      this.#watch(state)
    }
    if (this.#runs.size === 0) for (const state of this.#byId.values()) state.handle.pause()
  }

  /** Every observation after `afterSeq`, then each new one as it arrives (for `dye tail`). */
  subscribe(tapId: string, listener: (entry: BufferEntry) => void, afterSeq = 0): () => void {
    const state = this.#tap(tapId)
    for (const entry of state.buffer.since(afterSeq)) listener(entry)
    return state.buffer.onAdd((entry) => listener(entry))
  }

  async close(): Promise<void> {
    this.#closed = true
    const states = [...this.#byId.values()]
    this.#byId.clear()
    this.#taps.clear()
    for (const waiter of this.#waiters) waiter.wake()
    await Promise.allSettled(states.map((s) => s.handle.release()))
  }

  #tap(tapId: string): TapState {
    const state = this.#byId.get(tapId)
    if (!state) throw new DyeTapError(`No tap ${tapId} in this host.`)
    return state
  }

  #info(state: TapState): TapInfo {
    return {
      tapId: state.id,
      label: state.label,
      createdAt: state.handle.createdAt,
      coversFrom: state.handle.coversFrom(),
      ...(state.via !== undefined ? { via: state.via } : {}),
      ...(state.caveats !== undefined ? { caveats: state.caveats } : {}),
    }
  }

  /** Tells a tap which values runs wait for, when they change. */
  #watch(state: TapState): void {
    if (!state.handle.watch) return
    const values = state.buffer.registeredValues()
    const key = values.join('\n')
    if (key === state.watched) return
    state.watched = key
    state.handle.watch(values)
  }

  #wake(tapId: string, entry: BufferEntry): void {
    for (const waiter of this.#waiters) {
      if (waiter.tapId !== tapId) continue
      if (correlates(entry.observation, waiter.path, waiter.value)) waiter.wake()
    }
  }
}
