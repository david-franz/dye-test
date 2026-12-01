import { AsyncLocalStorage } from 'node:async_hooks'
import { DEFAULTS } from '../defaults'

/** One HTTP request and its response (or failure), kept for diagnostics and reports. */
export interface HttpExchange {
  method: string
  url: string
  status?: number
  durationMs: number
  requestBody?: string
  responseBody?: string
  error?: string
  at: number
}

const MAX_KEPT = 200

/**
 * Records HTTP exchanges for a run. `eventually` opens a scope per attempt, so it can report the
 * last request its own function made, even when other work runs concurrently.
 */
export class ExchangeRecorder {
  readonly #all: HttpExchange[] = []
  readonly #scope = new AsyncLocalStorage<HttpExchange[]>()

  get all(): readonly HttpExchange[] {
    return this.#all
  }

  record(exchange: HttpExchange): void {
    this.#all.push(exchange)
    if (this.#all.length > MAX_KEPT) this.#all.shift()
    this.#scope.getStore()?.push(exchange)
  }

  /** Runs `fn`, collecting the exchanges it makes into `into`. */
  scoped<T>(into: HttpExchange[], fn: () => T): T {
    return this.#scope.run(into, fn)
  }
}

/** Truncates a body for recording (spec §7.9: at most 64 KB). */
export function clip(text: string, limit: number = DEFAULTS.recordedBodyLimit): string {
  return text.length > limit ? `${text.slice(0, limit)}…(truncated)` : text
}

/** `GET http://host/path → 200 {"stock":5}` for messages. */
export function describeExchange(exchange: HttpExchange, bodyChars = 200): string {
  const outcome =
    exchange.error !== undefined
      ? `failed: ${exchange.error}`
      : `${exchange.status}${exchange.responseBody ? ` ${oneLine(exchange.responseBody, bodyChars)}` : ''}`
  return `${exchange.method} ${exchange.url} → ${outcome}`
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}
