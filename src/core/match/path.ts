import { DyeConfigError } from '../errors'

export type PathSegment = string | number

const cache = new Map<string, PathSegment[]>()

/**
 * Parses a restricted JSONPath (spec §7.8): `$` root, `.name`, `['name']`, `["name"]`, `[n]`.
 * No wildcards or filters.
 */
export function parsePath(path: string): PathSegment[] {
  const cached = cache.get(path)
  if (cached) return cached

  if (!path.startsWith('$')) {
    throw new DyeConfigError(`Path "${path}" must start with "$", for example $.body.orderId.`)
  }
  const segments: PathSegment[] = []
  let i = 1
  while (i < path.length) {
    const char = path[i]
    if (char === '.') {
      let end = i + 1
      while (end < path.length && path[end] !== '.' && path[end] !== '[') end++
      const name = path.slice(i + 1, end)
      if (name === '') throw invalid(path, i)
      segments.push(name)
      i = end
    } else if (char === '[') {
      const close = path.indexOf(']', i)
      if (close === -1) throw invalid(path, i)
      const inner = path.slice(i + 1, close)
      if (/^\d+$/.test(inner)) segments.push(Number(inner))
      else if (/^'.*'$|^".*"$/.test(inner)) segments.push(inner.slice(1, -1))
      else throw invalid(path, i)
      i = close + 1
    } else {
      throw invalid(path, i)
    }
  }
  cache.set(path, segments)
  return segments
}

/** Reads the value at `path` (a string or parsed segments). Missing segments give `undefined`. */
export function getPath(value: unknown, path: string | readonly PathSegment[]): unknown {
  const segments = typeof path === 'string' ? parsePath(path) : path
  let current = value
  for (const segment of segments) {
    if (current === null || typeof current !== 'object') return undefined
    if (typeof segment === 'number') {
      if (!Array.isArray(current)) return undefined
      current = current[segment]
    } else {
      if (Array.isArray(current)) return undefined
      current = (current as Record<string, unknown>)[segment]
    }
  }
  return current
}

/**
 * Formats segments for messages. With `root: '$'` it round-trips through {@link parsePath};
 * with `root: ''` it reads like `body.items[0].sku`.
 */
export function formatPath(segments: readonly PathSegment[], root = '$'): string {
  let text = root
  for (const segment of segments) {
    if (typeof segment === 'number') text += `[${segment}]`
    else if (/^[A-Za-z_$][\w$-]*$/.test(segment)) text += text === '' ? segment : `.${segment}`
    else text += `['${segment}']`
  }
  return text
}

function invalid(path: string, index: number): DyeConfigError {
  return new DyeConfigError(
    `Path "${path}" isn't valid at position ${index}. Use $, .name, ['name'] and [n], for example $.body.items[0].sku.`,
  )
}
