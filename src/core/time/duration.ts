import { DyeConfigError } from '../errors'

/** A duration: `'500ms'`, `'10s'`, `'2m'`, `'1h'`, `'1m30s'`, or a number of milliseconds. */
export type Duration = string | number

const UNIT_MS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 } as const
const PART = /(\d+(?:\.\d+)?)(ms|s|m|h)/y

/** Parses a {@link Duration} into milliseconds. `field` names the setting in error messages. */
export function parseDuration(value: Duration, field = 'duration'): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) {
      throw new DyeConfigError(
        `${field} must be a non-negative number of milliseconds, got ${String(value)}.`,
      )
    }
    return value
  }
  const text = value.trim()
  let total = 0
  let index = 0
  while (index < text.length) {
    PART.lastIndex = index
    const match = PART.exec(text)
    if (!match) break
    total += Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS]
    index = PART.lastIndex
  }
  if (text === '' || index !== text.length) {
    throw new DyeConfigError(
      `${field}: "${value}" isn't a duration. Use a form like 500ms, 10s, 2m, 1h or 1m30s.`,
    )
  }
  return Math.round(total)
}

/** Formats milliseconds for people: `410ms`, `2.1s`, `31.4s`, `1m12s`, `1h3m`. */
export function formatDuration(ms: number): string {
  const sign = ms < 0 ? '-' : ''
  const abs = Math.abs(ms)
  if (abs < 1_000) return `${sign}${Math.round(abs)}ms`
  if (abs < 60_000) return `${sign}${trimZero((abs / 1_000).toFixed(1))}s`
  const totalSeconds = Math.round(abs / 1_000)
  const hours = Math.floor(totalSeconds / 3_600)
  const minutes = Math.floor((totalSeconds % 3_600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${sign}${hours}h${minutes ? `${minutes}m` : ''}`
  return `${sign}${minutes}m${seconds ? `${seconds}s` : ''}`
}

function trimZero(text: string): string {
  return text.endsWith('.0') ? text.slice(0, -2) : text
}
