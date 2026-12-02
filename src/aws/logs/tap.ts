import { type FilteredLogEvent, FilterLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs'
import type { Resolved } from '../../core/adapters'
import { errorSummary } from '../../core/errors'
import type {
  TapAdapter,
  TapHandle,
  TapHostContext,
  TapObservation,
  TapStats,
} from '../../core/taps/types'
import { explainAwsError } from '../resources'
import { logsAdapter, logsClient } from './index'
import { filterPattern, parseLogLine } from './parse'
import { type UnwrapKind, unwrap } from './unwrap'

/**
 * Lines can reach CloudWatch Logs a while after their timestamp, so each poll reads back this far
 * past where the last one ended; event ids drop the repeats (spec §9.8). Measured in M6.
 */
export const OVERLAP_MS = 60_000
/** Pages one poll reads before carrying on from where it stopped next time. */
const MAX_PAGES = 5
const MAX_BACKOFF_MS = 30_000
/** Event ids remembered, to drop lines an overlapping read returns again. */
const SEEN_MAX = 20_000

/**
 * A log line watched in another tap's place (spec §9.9): one observation per message unwrapped from
 * it, keyed by the message's own id so two consumers logging one message count as a duplicate. A
 * line nothing unwraps from stays as it is, marked `unwrapped: false`.
 */
export function toObservations(
  group: string,
  event: FilteredLogEvent,
  observedAt: number,
  kind: UnwrapKind | undefined,
): TapObservation[] {
  const line = toObservation(group, event, observedAt)
  if (!kind) return [line]
  const messages = unwrap(kind, line.body)
  if (messages.length === 0) return [{ ...line, meta: { ...line.meta, unwrapped: false } }]
  return messages.map((message, index) => ({
    ...line,
    key: message.id ? `message|${message.id}` : `${line.key}#${index}`,
    body: message.body,
    attributes: message.attributes,
    meta: {
      ...line.meta,
      unwrapped: message.layers.join(' > '),
      ...(message.id ? { messageId: message.id } : {}),
    },
  }))
}

export function toObservation(
  group: string,
  event: FilteredLogEvent,
  observedAt: number,
): TapObservation {
  const message = event.message ?? ''
  return {
    key: `${group}|${event.eventId ?? `${event.logStreamName}|${event.timestamp}|${message}`}`,
    body: parseLogLine(message),
    attributes: {},
    meta: {
      logGroup: group,
      ...(event.logStreamName ? { logStream: event.logStreamName } : {}),
      ...(event.eventId ? { eventId: event.eventId } : {}),
    },
    // The emitting service's own clock, when it logged the line.
    at: {
      ms: event.timestamp ?? observedAt,
      clock: 'aws',
      precisionMs: 1,
      source: 'log event timestamp',
    },
    observedAt,
    raw: {
      message,
      timestamp: event.timestamp,
      ingestionTime: event.ingestionTime,
      logStreamName: event.logStreamName,
    },
  }
}

/**
 * One log group, read with FilterLogEvents (spec §9.8): one poll every `logsPollIntervalMs`, from
 * the lead before the earliest active run, filtered on AWS's side to the values runs wait for. A
 * value new to it gets one look-back over the runs' window. Nothing is created.
 */
class LogsTap implements TapHandle {
  readonly createdAt: number
  readonly #opened: number
  readonly #group: string
  readonly #target: string
  readonly #unwrap: UnwrapKind | undefined
  readonly #stats: TapStats = { received: 0, throttles: 0, errors: 0 }
  readonly #seen = new Set<string>()
  #watched: readonly string[] = []
  readonly #lookback = new Set<string>()
  /** Where the next poll carries on: the end of the last complete one, or where it stopped. */
  #cursor: number | undefined
  /** The last poll stopped part-way through, so the next carries on without the overlap. */
  #behind = false
  #paused = false
  #released = false
  #resume: (() => void)[] = []
  #wake: AbortController | undefined

  constructor(
    readonly ctx: TapHostContext,
    target: Resolved,
    unwrapKind: UnwrapKind | undefined,
    private readonly sink: (observation: TapObservation) => void,
  ) {
    this.createdAt = ctx.clock.now()
    this.#opened = ctx.since()
    this.#group = target.name
    this.#target = target.target
    this.#unwrap = unwrapKind
  }

  start(): void {
    void this.#loop()
  }

  /** Reads from the past, so it covers any run from where it was opened. */
  coversFrom(): number {
    return this.#opened
  }

  stats(): TapStats {
    return { ...this.#stats }
  }

  watch(values: readonly string[]): void {
    const added = values.filter((value) => !this.#watched.includes(value))
    this.#watched = [...values]
    for (const value of added) this.#lookback.add(value)
    if (added.length > 0) this.#wake?.abort()
  }

  pause(): void {
    this.#paused = true
    this.#wake?.abort()
  }

  resume(): void {
    this.#paused = false
    const waiting = this.#resume
    this.#resume = []
    for (const resolve of waiting) resolve()
  }

  async release(): Promise<void> {
    this.#released = true
    this.#wake?.abort()
    this.resume()
  }

  async #sleep(ms: number): Promise<void> {
    const wake = new AbortController()
    this.#wake = wake
    await this.ctx.clock.sleep(ms, wake.signal).catch(() => {})
    if (this.#wake === wake) this.#wake = undefined
  }

  async #loop(): Promise<void> {
    let failures = 0
    while (!this.#released) {
      if (this.#paused) {
        await new Promise<void>((resolve) => this.#resume.push(resolve))
        continue
      }
      const lookback = [...this.#lookback]
      try {
        if (lookback.length > 0) {
          // Values a run started waiting for since the last poll: their lines may be older.
          this.#lookback.clear()
          await this.#read(this.ctx.since(), lookback, Number.POSITIVE_INFINITY)
        }
        await this.#poll()
        failures = 0
        await this.#sleep(this.ctx.logsPollIntervalMs)
      } catch (error) {
        if (this.#released) return
        for (const value of lookback) if (this.#watched.includes(value)) this.#lookback.add(value)
        failures++
        if (/Throttling|LimitExceeded|TooManyRequests/.test(errorName(error))) {
          this.#stats.throttles++
        } else {
          this.#failed(error)
        }
        await this.#sleep(Math.min(MAX_BACKOFF_MS, this.ctx.logsPollIntervalMs * 2 ** failures))
      }
    }
  }

  async #poll(): Promise<void> {
    const started = this.ctx.clock.now()
    const since = this.ctx.since()
    const from =
      this.#cursor === undefined
        ? since
        : Math.max(since, this.#behind ? this.#cursor : this.#cursor - OVERLAP_MS)
    const last = await this.#read(from, this.#watched, MAX_PAGES)
    this.#behind = last !== undefined
    this.#cursor = last ?? started
  }

  /**
   * Reads lines from `from` on, carrying `values` (every line when none), for up to `pages` pages.
   * Returns the timestamp to carry on from when it stopped early, else undefined.
   */
  async #read(from: number, values: readonly string[], pages: number): Promise<number | undefined> {
    const pattern = filterPattern(values)
    let token: string | undefined
    let latest = from
    for (let page = 0; page < pages; page++) {
      let out: { events?: FilteredLogEvent[]; nextToken?: string }
      try {
        out = await logsClient(this.ctx).send(
          new FilterLogEventsCommand({
            // A name as logGroupName; an ARN (another account's group) as logGroupIdentifier.
            ...(this.#target.startsWith('arn:')
              ? { logGroupIdentifier: this.#target }
              : { logGroupName: this.#target }),
            startTime: from,
            ...(pattern ? { filterPattern: pattern } : {}),
            ...(token ? { nextToken: token } : {}),
          }),
        )
      } catch (error) {
        throw explainAwsError(error, {
          action: 'logs:FilterLogEvents',
          resource: `Log group ${this.#group}`,
        })
      }
      const now = this.ctx.clock.now()
      for (const event of out.events ?? []) {
        latest = Math.max(latest, event.timestamp ?? latest)
        const id = event.eventId ?? `${event.logStreamName}|${event.timestamp}|${event.message}`
        if (this.#seen.has(id)) continue
        this.#remember(id)
        this.#stats.received++
        for (const observation of toObservations(this.#group, event, now, this.#unwrap)) {
          this.sink(observation)
        }
      }
      token = out.nextToken
      if (!token) return undefined
      if (this.#released || this.#paused) break
    }
    return latest
  }

  #remember(id: string): void {
    this.#seen.add(id)
    if (this.#seen.size > SEEN_MAX) {
      // Sets iterate in insertion order: drop the oldest tenth.
      let drop = SEEN_MAX / 10
      for (const old of this.#seen) {
        this.#seen.delete(old)
        if (--drop <= 0) break
      }
    }
  }

  #failed(error: unknown): void {
    this.#stats.errors++
    this.#stats.lastError = errorSummary(error)
    this.#stats.lastErrorAt = this.ctx.clock.now()
    this.ctx.log.debug(`logs tap ${this.#group}: ${this.#stats.lastError}`)
  }
}

function errorName(error: unknown): string {
  const err = error as { name?: string; cause?: { name?: string } }
  return `${err?.name ?? ''} ${err?.cause?.name ?? ''}`
}

/** A log group read for lines carrying the dye; read-only, so it opens anywhere (spec §9.8). */
export const logsTapAdapter: TapAdapter = {
  service: 'logs',
  scheme: 'logs',
  resolve: (ctx, name) => logsAdapter.resolve(ctx, name),

  // Lines unwrapped for another tap are different observations from the same lines as logged.
  identity(target: Resolved, options) {
    return `${target.arn ?? target.target}|${options.unwrap ?? 'lines'}`
  },

  async open(ctx, target, options, sink) {
    const tap = new LogsTap(ctx, target, options.unwrap, sink)
    tap.start()
    return tap
  },
}
