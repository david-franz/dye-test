import { formatPath, type PathSegment } from '../match/path'
import type { TapObservation } from './types'

const MAX_DEPTH = 12

/**
 * Paths in an observation's body and attributes where one of `dyes` appears, as the whole value
 * or inside a string (spec §9.6). A dye at an unexpected path usually means `correlate` is wrong.
 */
export function dyePaths(observation: TapObservation, dyes: readonly string[]): string[] {
  const found = new Set<string>()
  const visit = (value: unknown, path: PathSegment[]) => {
    if (path.length > MAX_DEPTH) return
    if (typeof value === 'string' || typeof value === 'number') {
      const text = String(value)
      if (dyes.some((dye) => dye !== '' && text.includes(dye))) found.add(formatPath(path))
      return
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        visit(item, [...path, index])
      })
      return
    }
    if (value !== null && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) visit(item, [...path, key])
    }
  }
  visit(observation.body, ['body'])
  visit(observation.attributes, ['attributes'])
  return [...found]
}

/** Counts, per path, observations carrying a dye somewhere other than `correlate`. */
export function dyeElsewhere(
  observations: readonly TapObservation[],
  dyes: readonly string[],
  correlate: string,
): { path: string; count: number }[] {
  const counts = new Map<string, number>()
  for (const observation of observations) {
    for (const path of dyePaths(observation, dyes)) {
      if (path === correlate) continue
      counts.set(path, (counts.get(path) ?? 0) + 1)
    }
  }
  return [...counts]
    .map(([path, count]) => ({ path, count }))
    .sort((a, b) => b.count - a.count || a.path.localeCompare(b.path))
}
