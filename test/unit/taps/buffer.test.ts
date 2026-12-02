import { describe, expect, it } from 'vitest'
import { CONTAINS, TapBuffer } from '../../../src/core/taps/buffer'
import { dyeElsewhere, dyePaths } from '../../../src/core/taps/near-miss'
import type { TapObservation } from '../../../src/core/taps/types'

let now = 1_000_000
const clock = () => now

function obs(key: string, body: unknown, at = now): TapObservation {
  return {
    key,
    body,
    attributes: {},
    meta: {},
    at: { ms: at, clock: 'aws', precisionMs: 1, source: 'test' },
    observedAt: at,
    raw: body,
  }
}

const buffer = (maxCount = 100, maxAgeMs = 60_000) => new TapBuffer({ maxCount, maxAgeMs }, clock)
const seqs = (entries: { seq: number }[]) => entries.map((e) => e.seq)

describe('TapBuffer', () => {
  it('counts a redelivery as a duplicate, not a new observation', () => {
    const b = buffer()
    expect(b.add(obs('m1', { id: 'a' }))?.seq).toBe(1)
    expect(b.add(obs('m1', { id: 'a' }))).toBeUndefined()
    b.register('run', '$.body.id', 'a')
    expect(b.correlated('$.body.id', 'a', 0, 0).map((e) => e.duplicates)).toEqual([1])
  })

  it('indexes what it already holds when a value is registered late', () => {
    const b = buffer()
    b.add(obs('m1', { id: 'a' }))
    b.add(obs('m2', { id: 'b' }))
    b.register('run', '$.body.id', 'b')
    expect(seqs(b.correlated('$.body.id', 'b', 0, 0))).toEqual([2])
    b.add(obs('m3', { id: 'b' }))
    expect(seqs(b.correlated('$.body.id', 'b', 2, 0))).toEqual([3])
  })

  it('correlates by contains: the value anywhere in a text or JSON body', () => {
    const b = buffer()
    b.add(obs('m1', '2026-12-02 got order dye-123 for sku-9'))
    b.add(obs('m2', { level: 'INFO', event: { order: { id: 'dye-123' } } }))
    b.add(obs('m3', 'another order dye-456'))
    b.register('run', CONTAINS, 'dye-123')
    expect(seqs(b.correlated(CONTAINS, 'dye-123', 0, 0))).toEqual([1, 2])
    b.add(obs('m4', { message: 'retrying dye-123' }))
    expect(seqs(b.correlated(CONTAINS, 'dye-123', 2, 0))).toEqual([4])
    b.register('other', '$.body.id', 'x')
    expect(b.registeredValues()).toEqual(['dye-123', 'x'])
    b.unregister('run')
    expect(b.registeredValues()).toEqual(['x'])
  })

  it('compares numbers as strings, so a numeric dye matches a number field', () => {
    const b = buffer()
    b.register('run', '$.body.id', '482913077514')
    b.add(obs('m1', { id: 482913077514 }))
    expect(b.correlated('$.body.id', '482913077514', 0, 0)).toHaveLength(1)
  })

  it('ignores observations from before the window', () => {
    const b = buffer()
    b.register('run', '$.body.id', 'a')
    b.add(obs('old', { id: 'a' }, now - 10_000))
    b.add(obs('new', { id: 'a' }))
    expect(seqs(b.correlated('$.body.id', 'a', 0, now - 5_000))).toEqual([2])
  })

  it('evicts by count and age, but keeps what a live run registered until it ends', () => {
    const b = buffer(2, 60_000)
    b.register('run', '$.body.id', 'mine')
    b.add(obs('m1', { id: 'mine' }))
    b.add(obs('m2', { id: 'other' }))
    b.add(obs('m3', { id: 'other' }))
    expect(b.size).toBe(3) // m1 left the ring, but is pinned
    expect(b.correlated('$.body.id', 'mine', 0, 0)).toHaveLength(1)
    now += 61_000
    b.add(obs('m4', { id: 'other' }))
    expect(b.size).toBe(2) // m2 and m3 aged out; m1 still pinned
    b.unregister('run')
    expect(b.size).toBe(1)
    expect(b.correlated('$.body.id', 'mine', 0, 0)).toEqual([])
  })
})

describe('near misses', () => {
  it('finds a dye at any path in the body and attributes', () => {
    const o = obs('m', { order: { id: 'dye-1' }, items: [{ ref: 'x dye-1 y' }], n: 3 })
    o.attributes = { correlation: 'dye-1' }
    expect(dyePaths(o, ['dye-1']).sort()).toEqual([
      '$.attributes.correlation',
      '$.body.items[0].ref',
      '$.body.order.id',
    ])
  })

  it('counts paths other than correlate', () => {
    const list = [obs('a', { order: { id: 'dye-1' } }), obs('b', { order: { id: 'dye-1' } })]
    expect(dyeElsewhere(list, ['dye-1'], '$.body.orderId')).toEqual([
      { path: '$.body.order.id', count: 2 },
    ])
    expect(dyeElsewhere(list, ['dye-1'], '$.body.order.id')).toEqual([])
  })
})
