import { describe, expect, it } from 'vitest'
import {
  accepts,
  formatObservation,
  leafPaths,
  parseTailOptions,
} from '../../../src/cli/commands/tail'
import type { TapObservation } from '../../../src/core/taps/types'

const observation: TapObservation = {
  key: 'm1',
  body: { orderId: 'dye-1', items: [{ sku: 'a' }], empty: {} },
  attributes: { 'dye-test-run': 'run-1' },
  meta: { messageId: 'm1' },
  at: { ms: Date.UTC(2026, 11, 1, 12, 0, 1, 234), clock: 'aws', precisionMs: 1, source: 'x' },
  observedAt: 0,
  raw: { Message: '{"orderId":"dye-1"}' },
}

describe('dye tail', () => {
  it('prints an observation on one line, with attributes and, if asked, every path', () => {
    expect(formatObservation(observation, 'sns events', { format: 'pretty', paths: false })).toBe(
      [
        '12:00:01.234  sns events  m1  {"orderId":"dye-1","items":[{"sku":"a"}],"empty":{}}',
        '              attributes: dye-test-run=run-1',
      ].join('\n'),
    )
    const withPaths = formatObservation(observation, 'sns events', {
      format: 'pretty',
      paths: true,
    })
    expect(withPaths).toContain('              $.body.orderId = "dye-1"')
    expect(withPaths).toContain('              $.body.items[0].sku = "a"')
    expect(withPaths).toContain('              $.attributes.dye-test-run = "run-1"')
  })

  it('prints JSON lines without the raw record', () => {
    const line = JSON.parse(formatObservation(observation, 'x', { format: 'json', paths: false }))
    expect(line).toMatchObject({
      key: 'm1',
      at: '2026-12-01T12:00:01.234Z',
      body: { orderId: 'dye-1' },
    })
    expect(line.raw).toBeUndefined()
  })

  it('lists leaf paths, including empty objects', () => {
    expect(leafPaths(observation).map(([path]) => path)).toEqual([
      '$.body.orderId',
      '$.body.items[0].sku',
      '$.body.empty',
      '$.attributes.dye-test-run',
    ])
  })

  it('filters by match, correlate and equals, and text', () => {
    expect(accepts(observation, { match: { body: { orderId: 'dye-1' } } })).toBe(true)
    expect(accepts(observation, { match: { body: { orderId: 'x' } } })).toBe(false)
    expect(accepts(observation, { correlate: '$.body.orderId' })).toBe(true)
    expect(accepts(observation, { correlate: '$.body.nope' })).toBe(false)
    expect(accepts(observation, { correlate: '$.body.orderId', equals: 'dye-2' })).toBe(false)
    expect(accepts(observation, { grep: 'sku' })).toBe(true)
    expect(accepts(observation, { grep: 'missing' })).toBe(false)
  })

  it('checks its options', () => {
    expect(() => parseTailOptions('sns', { since: '10m' })).toThrow('--since is for Kinesis')
    expect(() => parseTailOptions('sns', { partitionKey: 'k' })).toThrow('--partition-key is for')
    expect(() => parseTailOptions('sns', { equals: 'x' })).toThrow('--equals needs --correlate')
    expect(() => parseTailOptions('sns', { format: 'xml' })).toThrow('--format is pretty or json')
    expect(() => parseTailOptions('sns', { count: '0' })).toThrow('--count must be a whole number')
    expect(() => parseTailOptions('sns', { match: '{nope' })).toThrow('--match must be JSON')
    expect(() => parseTailOptions('sns', { correlate: 'body.x' })).toThrow('must start with "$"')
    expect(parseTailOptions('kinesis', { since: '10m', count: '2' })).toMatchObject({
      sinceMs: 600_000,
      count: 2,
      format: 'pretty',
    })
  })
})
