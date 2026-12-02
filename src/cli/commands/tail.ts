import { DyeConfigError } from '../../core/errors'
import { findMismatches, type Matcher } from '../../core/match/matcher'
import { formatPath, getPath, type PathSegment } from '../../core/match/path'
import { formatBanner, type SessionCache } from '../../core/session'
import { autoSweep, type SweepDeps } from '../../core/sweep'
import { correlationValue } from '../../core/taps/buffer'
import { createTapHost, tapHostContext } from '../../core/taps/session'
import type { TapAdapter, TapObservation } from '../../core/taps/types'
import { systemClock } from '../../core/time/clock'
import { formatDuration, parseDuration } from '../../core/time/duration'
import { parseTarget } from '../../core/uri'
import type { CliIo } from '../io'
import { type GlobalOptions, sessionRequest } from './env'

export interface TailOptions {
  match?: string
  correlate?: string
  equals?: string
  grep?: string
  paths?: boolean
  count?: string
  format?: string
  since?: string
  partitionKey?: string
}

export interface TailDeps {
  sessions: SessionCache
  io: CliIo
  globals: GlobalOptions
  sweep: SweepDeps
  tapAdapterFor: (scheme: string) => TapAdapter | undefined
  /** Stops the tail, as Ctrl-C does. */
  signal: AbortSignal
}

interface Filter {
  match?: Matcher
  correlate?: string
  equals?: string
  grep?: string
}

/** Every leaf of an observation's body and attributes, as `$.body.order.id` and its value. */
export function leafPaths(observation: TapObservation): [string, unknown][] {
  const out: [string, unknown][] = []
  const visit = (value: unknown, path: PathSegment[]) => {
    if (Array.isArray(value)) {
      if (value.length === 0) out.push([formatPath(path), value])
      value.forEach((item, index) => {
        visit(item, [...path, index])
      })
    } else if (value !== null && typeof value === 'object') {
      const entries = Object.entries(value)
      if (entries.length === 0) out.push([formatPath(path), value])
      for (const [key, item] of entries) visit(item, [...path, key])
    } else {
      out.push([formatPath(path), value])
    }
  }
  visit(observation.body, ['body'])
  if (Object.keys(observation.attributes).length > 0) visit(observation.attributes, ['attributes'])
  return out
}

/** One observation, as `dye tail` prints it (spec §13.5). */
export function formatObservation(
  observation: TapObservation,
  label: string,
  options: { format: 'pretty' | 'json'; paths: boolean },
): string {
  if (options.format === 'json') {
    const { raw: _raw, ...rest } = observation
    return JSON.stringify({ ...rest, at: new Date(observation.at.ms).toISOString() })
  }
  const time = new Date(observation.at.ms).toISOString().slice(11, 23)
  const id = String(
    observation.meta.messageId ?? observation.meta.sequenceNumber ?? observation.key,
  )
  const body =
    typeof observation.body === 'string' ? observation.body : JSON.stringify(observation.body)
  const lines = [`${time}  ${label}  ${id}  ${body}`]
  const indent = ' '.repeat(14)
  const attributes = Object.entries(observation.attributes)
  if (attributes.length > 0) {
    lines.push(`${indent}attributes: ${attributes.map(([k, v]) => `${k}=${v}`).join(', ')}`)
  }
  if (options.paths) {
    for (const [path, value] of leafPaths(observation)) {
      lines.push(`${indent}${path} = ${JSON.stringify(value)}`)
    }
  }
  return lines.join('\n')
}

export function accepts(observation: TapObservation, filter: Filter): boolean {
  if (filter.correlate !== undefined) {
    const value = correlationValue(getPath(observation, filter.correlate))
    if (filter.equals !== undefined ? value !== filter.equals : value === undefined) return false
  }
  if (filter.match !== undefined && findMismatches(filter.match, observation, 1).length > 0) {
    return false
  }
  if (filter.grep !== undefined) {
    const text = `${JSON.stringify(observation.body)}\n${JSON.stringify(observation.raw)}`
    if (!text.includes(filter.grep)) return false
  }
  return true
}

/** Checks `dye tail`'s options before anything connects. */
export function parseTailOptions(scheme: string, options: TailOptions) {
  const kinesisOnly = (flag: string, set: unknown) => {
    if (set !== undefined && scheme !== 'kinesis') {
      throw new DyeConfigError(`${flag} is for Kinesis streams only.`)
    }
  }
  if (options.since !== undefined && scheme !== 'kinesis' && scheme !== 'logs') {
    throw new DyeConfigError('--since is for Kinesis streams and log groups only.')
  }
  kinesisOnly('--partition-key', options.partitionKey)
  if (options.equals !== undefined && options.correlate === undefined) {
    throw new DyeConfigError(
      '--equals needs --correlate: the path to compare, e.g. $.body.orderId.',
    )
  }
  const format = options.format ?? 'pretty'
  if (format !== 'pretty' && format !== 'json') {
    throw new DyeConfigError(`--format is pretty or json, got "${format}".`)
  }
  let count: number | undefined
  if (options.count !== undefined) {
    count = Number(options.count)
    if (!Number.isInteger(count) || count < 1) {
      throw new DyeConfigError(
        `--count must be a whole number of at least 1, got "${options.count}".`,
      )
    }
  }
  let match: Matcher | undefined
  if (options.match !== undefined) {
    try {
      match = JSON.parse(options.match)
    } catch {
      throw new DyeConfigError(`--match must be JSON, e.g. '{"body":{"type":"StockReserved"}}'.`)
    }
  }
  if (options.correlate !== undefined) getPath({}, options.correlate) // validates the path
  return {
    format: format as 'pretty' | 'json',
    count,
    sinceMs: options.since !== undefined ? parseDuration(options.since, '--since') : 0,
    filter: {
      ...(match !== undefined ? { match } : {}),
      ...(options.correlate !== undefined ? { correlate: options.correlate } : {}),
      ...(options.equals !== undefined ? { equals: options.equals } : {}),
      ...(options.grep !== undefined ? { grep: options.grep } : {}),
    },
  }
}

/**
 * `dye tail` (spec §13.5): opens a tap in this process and prints what arrives, until Ctrl-C or
 * `--count`. Messages go to stdout; the banner and status lines go to stderr.
 */
export async function tail(target: string, options: TailOptions, deps: TailDeps): Promise<void> {
  const parsed = parseTarget(target)
  if (!parsed) {
    throw new DyeConfigError(
      `dye tail needs a target such as sns://<topic> or kinesis://<stream>, got "${target}".`,
    )
  }
  const adapter = deps.tapAdapterFor(parsed.scheme)
  if (!adapter) {
    throw new DyeConfigError(
      `dye tail watches SNS topics, Kinesis streams and log groups; ${parsed.scheme}:// isn't one.`,
    )
  }
  const settings = parseTailOptions(parsed.scheme, options)
  const { io, signal } = deps
  const session = await deps.sessions.get(sessionRequest(deps.globals))
  io.err(formatBanner(session))
  await autoSweep(session, deps.sweep)

  const host = createTapHost(session)
  const runId = `tail-${process.pid}`
  try {
    await host.begin({ runId, startedAt: Date.now() - settings.sinceMs })
    const resolved = await adapter.resolve(tapHostContext(session), parsed.name)
    const opened = await host.open(adapter, {
      service: adapter.service,
      target: resolved,
      options: {},
    })
    const info = await host.include(
      opened.tapId,
      options.partitionKey !== undefined ? { partitionKey: options.partitionKey } : 'all',
    )
    const warmup = info.coversFrom - Date.now()
    if (warmup > 0) {
      io.err(`tap warming up (${formatDuration(warmup)})…`)
      await systemClock.sleep(warmup, signal).catch(() => {})
    }
    if (signal.aborted) return
    io.err(`watching ${info.label}. Ctrl-C to stop.`)
    await new Promise<void>((resolve) => {
      let printed = 0
      let done = false
      let off: (() => void) | undefined
      const finish = () => {
        done = true
        off?.()
        resolve()
      }
      off = host.subscribe(info.tapId, (entry) => {
        if (done || !accepts(entry.observation, settings.filter)) return
        io.out(
          formatObservation(entry.observation, info.label, {
            format: settings.format,
            paths: options.paths ?? false,
          }),
        )
        if (settings.count !== undefined && ++printed >= settings.count) finish()
      })
      if (done) off()
      signal.addEventListener('abort', finish, { once: true })
    })
  } finally {
    await host.end(runId)
    await host.close()
  }
}
