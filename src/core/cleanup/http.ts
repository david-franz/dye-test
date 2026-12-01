import { DyeCleanupError, DyeConfigError } from '../errors'
import type { FixtureContext, Json } from './fixture'

/**
 * An inline YAML fixture's delete, already interpolated (spec §8.3, §11.2). It's what the ledger
 * stores as an `http` entry, so `dye sweep` can replay it without the scenario file.
 */
export interface HttpCleanup {
  method: string
  /** A path for `api`, or an absolute URL. */
  target: string
  api?: string
  headers?: Record<string, string>
  query?: Record<string, string | number | boolean>
  body?: Json
}

/**
 * Sends an inline fixture's delete. It succeeds on a 2xx or 3xx, and on 404 or 410, which mean the
 * thing is already gone; anything else is a cleanup failure, kept in the ledger for sweep.
 */
export async function runHttpCleanup(ctx: FixtureContext, request: HttpCleanup): Promise<void> {
  const client = request.api ? ctx.api[request.api] : ctx.http
  if (!client) {
    throw new DyeConfigError(
      `The delete uses api "${request.api}", which isn't in the config's apis (${Object.keys(ctx.api).join(', ') || 'none'}).`,
    )
  }
  const response = await client.request({
    method: request.method,
    path: request.target,
    ...(request.headers ? { headers: request.headers } : {}),
    ...(request.query ? { query: request.query } : {}),
    ...(request.body !== undefined ? { body: request.body } : {}),
  })
  if (response.status < 400 || response.status === 404 || response.status === 410) return
  throw new DyeCleanupError(
    `${request.method} ${request.target} answered ${response.status}${typeof response.body === 'string' && response.body ? `: ${response.body.slice(0, 200)}` : ''}`,
  )
}

export function isHttpCleanup(value: unknown): value is HttpCleanup {
  const v = value as Partial<HttpCleanup> | null
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof v.method === 'string' &&
    typeof v.target === 'string'
  )
}
