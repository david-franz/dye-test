import pc from 'picocolors'
import { formatDuration } from '../time/duration'
import type { Timestamp, TraceEntry } from './trace'

export interface CleanupOutcome {
  label: string
  status: 'ok' | 'failed' | 'timeout' | 'skipped'
  durationMs: number
  error?: string
}

export interface RunSummary {
  name: string
  short: string
  environment?: string
  localstack?: boolean
  status: 'passed' | 'failed'
  startedAt: number
  durationMs: number
  entries: readonly TraceEntry[]
  cleanup: readonly CleanupOutcome[]
  /** Set when cleanup didn't finish, so `dye sweep` can retry it. */
  ledgerFile?: string
}

/** Whether to colour output: a terminal, not CI, and NO_COLOR unset. */
export function colorEnabled(stream: NodeJS.WriteStream = process.stdout): boolean {
  return Boolean(stream.isTTY) && !process.env.CI && !process.env.NO_COLOR
}

const PRECISION_SHOWN_FROM_MS = 100

/** Renders a run as the console trace (spec §14). */
export function formatRun(summary: RunSummary, options: { color?: boolean } = {}): string {
  const c = pc.createColors(options.color ?? false)
  const lines: string[] = []

  const meta = [`run=${summary.short}`, summary.environment ? `env=${summary.environment}` : '']
    .filter(Boolean)
    .join('  ')
  if (summary.status === 'passed') {
    lines.push(
      `${c.green('✓')} ${summary.name}   ${c.dim(meta)}  ${formatDuration(summary.durationMs)}`,
    )
  } else {
    lines.push(
      `${c.red('✗')} ${summary.name}   ${c.dim(meta)}  ${c.red(`failed after ${formatDuration(summary.durationMs)}`)}`,
    )
    const stuck = stuckLine(summary.entries)
    if (stuck) lines.push(`  ${stuck}`)
  }
  if (summary.localstack) lines.push(`  ${c.yellow('LocalStack: timings don’t reflect AWS')}`)
  if (summary.entries.length > 0 || summary.cleanup.length > 0) lines.push('')

  const reference = referenceTime(summary)
  const idWidth = Math.max(
    8,
    ...summary.entries.map((e) => e.id.length),
    summary.cleanup.length ? 7 : 0,
  )
  const labels = summary.entries.map(labelOf)
  const labelWidth = Math.min(40, Math.max(0, ...labels.map((l) => l.length)))
  const indent = ' '.repeat(2 + idWidth + 2)

  summary.entries.forEach((entry, index) => {
    const label = labels[index] ?? entry.label
    const head = `  ${entry.id.padEnd(idWidth)}  ${label.padEnd(labelWidth)}  `
    const note = okNote(entry)
    if (note !== undefined) {
      lines.push(`${head}${c.dim(note)}`.trimEnd())
    } else if (entry.status === 'ok' && entry.at) {
      const relative = entry.at.ms - reference.ms
      // Seen through a consumer's logs (spec §9.9): the time is when it logged, not when it passed.
      const approx = entry.at.clock !== reference.clock || entry.detail.via !== undefined ? '~' : ''
      // formatDuration already gives negative offsets their sign: -638ms, not +-638ms.
      const sign = relative < 0 ? '' : '+'
      const parts = [`${approx}${sign}${formatDuration(relative)}`.padEnd(8)]
      const delta = deltaText(entry, summary.entries)
      if (delta) parts.push(c.dim(delta))
      if (entry.at.precisionMs >= PRECISION_SHOWN_FROM_MS) {
        parts.push(c.dim(`±${formatDuration(entry.at.precisionMs)}`))
      }
      lines.push(`${head}${parts.join(' ')}`.trimEnd())
      if (typeof entry.detail.via === 'string')
        lines.push(`${indent}${c.dim(`via ${entry.detail.via}`)}`)
    } else if (entry.status === 'running') {
      lines.push(`${head}${c.yellow('still running')}`.trimEnd())
    } else {
      const [first = 'failed', ...rest] = (entry.error ?? 'failed').split('\n')
      lines.push(`${head}${c.red(first)}`)
      for (const line of rest) lines.push(`${indent}${c.dim(line)}`)
    }
  })

  for (const outcome of summary.cleanup) {
    const label = `${'cleanup'.padEnd(idWidth)}  ${outcome.label}`
    if (outcome.status === 'ok') lines.push(`  ${label}`)
    else {
      const what = outcome.status === 'timeout' ? 'timed out' : outcome.status
      lines.push(`  ${label} ${c.red(`${what}${outcome.error ? `: ${outcome.error}` : ''}`)}`)
    }
  }
  if (summary.ledgerFile) {
    lines.push(
      `  ${'ledger'.padEnd(idWidth)}  ${c.yellow(`kept for "dye sweep": ${summary.ledgerFile}`)}`,
    )
  }
  return lines.join('\n')
}

/** Passed entries that have no time to show: `never` and waiting for taps. */
function okNote(entry: TraceEntry): string | undefined {
  if (entry.status !== 'ok') return undefined
  const ms = entry.detail.withinMs
  if (entry.kind === 'never') {
    return typeof ms === 'number' ? `not seen within ${formatDuration(ms)}` : 'not seen'
  }
  if (entry.kind === 'tap') {
    const waited = entry.detail.waitedMs
    return typeof waited === 'number' ? `live after ${formatDuration(waited)}` : 'live'
  }
  return undefined
}

function labelOf(entry: TraceEntry): string {
  // A label that just repeats the id says nothing; show what kind of entry it is instead.
  const label = entry.label === entry.id ? entry.kind : entry.label
  const attempts = entry.detail.attempts
  return typeof attempts === 'number' && attempts > 1 ? `${label} (${attempts} tries)` : label
}

/** The run's first put, or the run start when nothing was put. */
function referenceTime(summary: RunSummary): Timestamp {
  const firstPut = summary.entries.find((e) => e.kind === 'put' && e.at)
  return firstPut?.at ?? { ms: summary.startedAt, clock: 'local', precisionMs: 0, source: 'run' }
}

function deltaText(entry: TraceEntry, entries: readonly TraceEntry[]): string | undefined {
  if (!entry.after || !entry.at) return undefined
  const upstream = entries.find((e) => e.id === entry.after)
  if (!upstream?.at) return undefined
  const approx = upstream.at.clock !== entry.at.clock ? '~' : ''
  return `Δ${approx}${formatDuration(entry.at.ms - upstream.at.ms)} from ${upstream.id}`
}

/** `stuck between X and Y`: the last entry reached before the first one that failed. */
function stuckLine(entries: readonly TraceEntry[]): string | undefined {
  // Waiting for taps is setup, not a point the dye passed.
  const points = entries.filter((e) => e.kind !== 'tap')
  const failedIndex = points.findIndex((e) => e.status === 'failed' || e.status === 'timeout')
  if (failedIndex === -1) {
    const last = points.at(-1)
    return last ? `failed after ${last.id}` : undefined
  }
  const failed = points[failedIndex]
  const reached = points.slice(0, failedIndex).filter((e) => e.status === 'ok')
  const before = reached.at(-1)
  return before ? `stuck between ${before.id} and ${failed?.id}` : `stuck at ${failed?.id}`
}
