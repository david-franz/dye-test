import { describe, expect, it } from 'vitest'
import { DyeConfigError } from '../../../src/core/errors'
import { formatPath, getPath, parsePath } from '../../../src/core/match/path'

describe('parsePath', () => {
  it.each([
    ['$', []],
    ['$.body', ['body']],
    ['$.body.orderId', ['body', 'orderId']],
    ['$.items[0].sku', ['items', 0, 'sku']],
    ["$['a.b'].c", ['a.b', 'c']],
    ['$["x y"]', ['x y']],
    ['$.attributes.correlation-id', ['attributes', 'correlation-id']],
  ])('parses %s', (path, expected) => {
    expect(parsePath(path)).toEqual(expected)
  })

  it.each(['body.orderId', '$.', '$..a', '$[a]', '$[0', '$.a[x]', '$a'])('rejects %s', (path) => {
    expect(() => parsePath(path)).toThrow(DyeConfigError)
  })

  it('explains the form in the error', () => {
    expect(() => parsePath('orderId')).toThrow('must start with "$"')
  })
})

describe('getPath', () => {
  const doc = { body: { orderId: 'o-1', items: [{ sku: 'a' }, { sku: 'b' }], 'a.b': 1 } }

  it('reads nested values', () => {
    expect(getPath(doc, '$.body.orderId')).toBe('o-1')
    expect(getPath(doc, '$.body.items[1].sku')).toBe('b')
    expect(getPath(doc, "$.body['a.b']")).toBe(1)
    expect(getPath(doc, '$')).toBe(doc)
  })

  it('gives undefined for anything missing', () => {
    expect(getPath(doc, '$.body.missing')).toBeUndefined()
    expect(getPath(doc, '$.body.items[5].sku')).toBeUndefined()
    expect(getPath(doc, '$.body.orderId.deeper')).toBeUndefined()
    expect(getPath(doc, '$.body.items.sku')).toBeUndefined()
    expect(getPath(doc, '$.body[0]')).toBeUndefined()
    expect(getPath(null, '$.a')).toBeUndefined()
  })
})

describe('formatPath', () => {
  it('round-trips through parsePath', () => {
    for (const path of ['$.body.orderId', '$.items[0].sku', "$['a.b'].c"]) {
      expect(formatPath(parsePath(path))).toBe(path)
    }
  })

  it('reads naturally without a root', () => {
    expect(formatPath(['body', 'items', 0, 'sku'], '')).toBe('body.items[0].sku')
    expect(formatPath([], '')).toBe('')
  })
})
