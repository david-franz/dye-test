import { DyeConfigError } from '../errors'
import { formatPath, type PathSegment } from './path'

/**
 * An expected value, matched as a subset (spec §7.8): objects match on the keys given, arrays
 * element by element, scalars by strict equality. Objects whose keys all start with `$` are
 * operators, e.g. `{ $gte: 1, $lte: 5 }`. A literal key starting with `$` is written `$$key`.
 */
export type Matcher = unknown

export interface Mismatch {
  path: readonly PathSegment[]
  message: string
}

const OPERATORS = [
  '$ne',
  '$gt',
  '$gte',
  '$lt',
  '$lte',
  '$in',
  '$exists',
  '$regex',
  '$contains',
  '$any',
] as const
type Operator = (typeof OPERATORS)[number]

const MAX_MISMATCHES = 20

export function matches(expected: Matcher, actual: unknown): boolean {
  return findMismatches(expected, actual, 1).length === 0
}

/** Every way `actual` fails to match `expected`, up to `limit`. Empty means it matches. */
export function findMismatches(
  expected: Matcher,
  actual: unknown,
  limit = MAX_MISMATCHES,
): Mismatch[] {
  const out: Mismatch[] = []
  walk(expected, actual, [], out, limit)
  return out
}

/** One mismatch per line, e.g. `body.stock: expected 3, got 5`. */
export function describeMismatches(mismatches: readonly Mismatch[], max = 5): string {
  const lines = mismatches
    .slice(0, max)
    .map((m) => `${formatPath(m.path, '') || 'value'}: ${m.message}`)
  if (mismatches.length > max) lines.push(`…and ${mismatches.length - max} more`)
  return lines.join('\n')
}

function walk(
  expected: unknown,
  actual: unknown,
  path: PathSegment[],
  out: Mismatch[],
  limit: number,
): void {
  if (out.length >= limit) return
  const fail = (message: string) => {
    out.push({ path: [...path], message })
  }

  const operators = operatorsOf(expected)
  if (operators) {
    for (const [operator, operand] of operators) {
      const problem = checkOperator(operator, operand, actual)
      if (problem) fail(problem)
    }
    return
  }

  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) {
      fail(`expected an array, got ${show(actual)}`)
    } else if (actual.length !== expected.length) {
      fail(`expected ${expected.length} items, got ${actual.length}`)
    } else {
      expected.forEach((item, index) => {
        walk(item, actual[index], [...path, index], out, limit)
      })
    }
    return
  }

  if (isPlainObject(expected)) {
    if (!isPlainObject(actual)) {
      fail(`expected an object, got ${show(actual)}`)
      return
    }
    for (const [rawKey, value] of Object.entries(expected)) {
      const key = rawKey.startsWith('$$') ? rawKey.slice(1) : rawKey
      walk(value, actual[key], [...path, key], out, limit)
    }
    return
  }

  if (!same(expected, actual)) fail(`expected ${show(expected)}, got ${show(actual)}`)
}

function operatorsOf(expected: unknown): [Operator, unknown][] | undefined {
  if (!isPlainObject(expected)) return undefined
  const keys = Object.keys(expected)
  const isOperator = (key: string) => key.startsWith('$') && !key.startsWith('$$')
  if (keys.length === 0 || !keys.some(isOperator)) return undefined
  if (!keys.every(isOperator)) {
    throw new DyeConfigError(
      `A matcher mixes operators and keys (${keys.join(', ')}). Put operators in their own object, or write literal "$" keys as "$$key".`,
    )
  }
  return keys.map((key) => {
    if (!(OPERATORS as readonly string[]).includes(key)) {
      throw new DyeConfigError(`Unknown matcher operator "${key}". Known: ${OPERATORS.join(', ')}.`)
    }
    return [key as Operator, expected[key]]
  })
}

function checkOperator(operator: Operator, operand: unknown, actual: unknown): string | undefined {
  switch (operator) {
    case '$any':
      return undefined
    case '$exists':
      if (operand === (actual !== undefined)) return undefined
      return operand ? 'expected a value, got nothing' : `expected nothing, got ${show(actual)}`
    case '$ne':
      return matches(operand, actual) ? `expected anything but ${show(operand)}` : undefined
    case '$in': {
      if (!Array.isArray(operand)) throw new DyeConfigError('$in needs an array of values.')
      if (operand.some((option) => matches(option, actual))) return undefined
      return `expected one of ${show(operand)}, got ${show(actual)}`
    }
    case '$gt':
    case '$gte':
    case '$lt':
    case '$lte': {
      const symbol = { $gt: '>', $gte: '>=', $lt: '<', $lte: '<=' }[operator]
      const comparable =
        (typeof actual === 'number' && typeof operand === 'number') ||
        (typeof actual === 'string' && typeof operand === 'string')
      if (!comparable) return `expected ${symbol} ${show(operand)}, got ${show(actual)}`
      const a = actual as number | string
      const b = operand as number | string
      const ok =
        operator === '$gt'
          ? a > b
          : operator === '$gte'
            ? a >= b
            : operator === '$lt'
              ? a < b
              : a <= b
      return ok ? undefined : `expected ${symbol} ${show(operand)}, got ${show(actual)}`
    }
    case '$regex': {
      const pattern = toRegExp(operand)
      if (typeof actual === 'string' && pattern.test(actual)) return undefined
      return `expected to match ${String(pattern)}, got ${show(actual)}`
    }
    case '$contains': {
      if (Array.isArray(actual)) {
        if (actual.some((item) => matches(operand, item))) return undefined
        return `expected an array containing ${show(operand)}, got ${show(actual)}`
      }
      if (typeof actual === 'string' && typeof operand === 'string') {
        return actual.includes(operand)
          ? undefined
          : `expected to contain ${show(operand)}, got ${show(actual)}`
      }
      return `expected an array or string containing ${show(operand)}, got ${show(actual)}`
    }
  }
}

function toRegExp(operand: unknown): RegExp {
  if (operand instanceof RegExp) return operand
  if (typeof operand !== 'string') throw new DyeConfigError('$regex needs a string pattern.')
  try {
    return new RegExp(operand)
  } catch (error) {
    throw new DyeConfigError(`$regex pattern "${operand}" isn't a valid regular expression.`, {
      cause: error,
    })
  }
}

function same(a: unknown, b: unknown): boolean {
  return a === b || (Number.isNaN(a) && Number.isNaN(b))
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** A short, readable rendering of a value for messages. */
export function show(value: unknown, max = 60): string {
  if (value === undefined) return 'nothing'
  let text: string
  try {
    text =
      typeof value === 'string' ? JSON.stringify(value) : (JSON.stringify(value) ?? String(value))
  } catch {
    text = String(value)
  }
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}
