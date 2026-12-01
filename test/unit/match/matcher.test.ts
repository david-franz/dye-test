import { describe, expect, it } from 'vitest'
import { DyeConfigError } from '../../../src/core/errors'
import { describeMismatches, findMismatches, matches } from '../../../src/core/match/matcher'

const diff = (expected: unknown, actual: unknown) =>
  describeMismatches(findMismatches(expected, actual))

describe('subset matching', () => {
  it('compares scalars strictly', () => {
    expect(matches(3, 3)).toBe(true)
    expect(matches('3', 3)).toBe(false)
    expect(matches(null, null)).toBe(true)
    expect(matches(null, undefined)).toBe(false)
    expect(matches(Number.NaN, Number.NaN)).toBe(true)
    expect(diff('a', 'b')).toBe('value: expected "a", got "b"')
  })

  it('matches objects on the keys given and ignores the rest', () => {
    const actual = { status: 200, body: { stock: 3, name: 'sku' }, headers: {} }
    expect(matches({ status: 200, body: { stock: 3 } }, actual)).toBe(true)
    expect(diff({ body: { stock: 3 } }, { body: { stock: 5 } })).toBe(
      'body.stock: expected 3, got 5',
    )
  })

  it('reports missing keys as nothing', () => {
    expect(diff({ body: { stock: 3 } }, { body: {} })).toBe('body.stock: expected 3, got nothing')
  })

  it('needs an object where an object is expected', () => {
    expect(diff({ body: { stock: 3 } }, { body: 'text' })).toBe(
      'body: expected an object, got "text"',
    )
    expect(matches({}, [])).toBe(false)
  })

  it('matches arrays element by element, at the same length', () => {
    expect(matches([{ sku: 'a' }, { sku: 'b' }], [{ sku: 'a', qty: 1 }, { sku: 'b' }])).toBe(true)
    expect(diff([1, 2], [1, 2, 3])).toBe('value: expected 2 items, got 3')
    expect(diff({ items: [1, 2] }, { items: [1, 9] })).toBe('items[1]: expected 2, got 9')
  })

  it('lists several mismatches, capped', () => {
    const found = findMismatches({ a: 1, b: 2, c: 3 }, { a: 0, b: 0, c: 0 })
    expect(found).toHaveLength(3)
    expect(describeMismatches(found, 2)).toBe(
      'a: expected 1, got 0\nb: expected 2, got 0\n…and 1 more',
    )
  })

  it('treats $$key as a literal key starting with $', () => {
    expect(matches({ $$ref: 'x' }, { $ref: 'x' })).toBe(true)
    expect(matches({ $$ref: 'x' }, { $ref: 'y' })).toBe(false)
  })
})

describe('operators', () => {
  it('$any matches anything, including nothing', () => {
    expect(matches({ id: { $any: true } }, { id: 'x' })).toBe(true)
    expect(matches({ id: { $any: true } }, {})).toBe(true)
  })

  it('$exists checks presence', () => {
    expect(matches({ id: { $exists: true } }, { id: 0 })).toBe(true)
    expect(diff({ id: { $exists: true } }, {})).toBe('id: expected a value, got nothing')
    expect(matches({ id: { $exists: false } }, {})).toBe(true)
    expect(diff({ id: { $exists: false } }, { id: 1 })).toBe('id: expected nothing, got 1')
  })

  it('$ne', () => {
    expect(matches({ $ne: 'PENDING' }, 'DONE')).toBe(true)
    expect(diff({ $ne: 'PENDING' }, 'PENDING')).toBe('value: expected anything but "PENDING"')
  })

  it('$in', () => {
    expect(matches({ $in: ['A', 'B'] }, 'B')).toBe(true)
    expect(diff({ $in: ['A', 'B'] }, 'C')).toBe('value: expected one of ["A","B"], got "C"')
    expect(() => matches({ $in: 'A' }, 'A')).toThrow('$in needs an array')
  })

  it('$gt, $gte, $lt, $lte compare numbers or strings, and combine into ranges', () => {
    expect(matches({ $gt: 2 }, 3)).toBe(true)
    expect(matches({ $gte: 3 }, 3)).toBe(true)
    expect(matches({ $lt: 'b' }, 'a')).toBe(true)
    expect(matches({ $gte: 1, $lte: 5 }, 5)).toBe(true)
    expect(diff({ $gte: 1, $lte: 5 }, 6)).toBe('value: expected <= 5, got 6')
    expect(diff({ $gt: 2 }, '3')).toBe('value: expected > 2, got "3"')
  })

  it('$regex', () => {
    expect(matches({ $regex: '^dye-' }, 'dye-01jx')).toBe(true)
    expect(matches({ $regex: /^dye-/ }, 'dye-01jx')).toBe(true)
    expect(diff({ $regex: '^dye-' }, 42)).toBe('value: expected to match /^dye-/, got 42')
    expect(() => matches({ $regex: '(' }, 'x')).toThrow(/isn't a valid regular expression/)
  })

  it('$contains looks inside arrays (subset match) and strings', () => {
    expect(matches({ $contains: { sku: 'a' } }, [{ sku: 'b' }, { sku: 'a', qty: 2 }])).toBe(true)
    expect(matches({ $contains: 'ship' }, 'shipped')).toBe(true)
    expect(diff({ $contains: 'x' }, ['a'])).toBe(
      'value: expected an array containing "x", got ["a"]',
    )
    expect(diff({ $contains: 'x' }, 5)).toBe(
      'value: expected an array or string containing "x", got 5',
    )
  })

  it('rejects unknown operators and mixed objects', () => {
    expect(() => matches({ $gte: 1, $nope: 2 }, 1)).toThrow(DyeConfigError)
    expect(() => matches({ $nope: 1 }, 1)).toThrow('Unknown matcher operator "$nope"')
    expect(() => matches({ $gt: 1, stock: 2 }, {})).toThrow('mixes operators and keys')
  })
})
