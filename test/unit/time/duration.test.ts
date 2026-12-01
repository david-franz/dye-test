import { describe, expect, it } from 'vitest'
import { DyeConfigError } from '../../../src/core/errors'
import { formatDuration, parseDuration } from '../../../src/core/time/duration'

describe('parseDuration', () => {
  it.each([
    ['500ms', 500],
    ['10s', 10_000],
    ['2m', 120_000],
    ['1h', 3_600_000],
    ['1m30s', 90_000],
    ['1h30m', 5_400_000],
    ['1.5s', 1_500],
    [' 2s ', 2_000],
    [250, 250],
    [0, 0],
  ])('parses %j as %d ms', (input, expected) => {
    expect(parseDuration(input)).toBe(expected)
  })

  it.each(['', 'abc', '10', '5 s', '10sec', '-1s', '1s2'])('rejects %j', (input) => {
    expect(() => parseDuration(input, 'within')).toThrow(DyeConfigError)
    expect(() => parseDuration(input, 'within')).toThrow(/within: .* isn't a duration/)
  })

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])('rejects the number %d', (input) => {
    expect(() => parseDuration(input, 'timeout')).toThrow(/timeout must be a non-negative number/)
  })
})

describe('formatDuration', () => {
  it.each([
    [0, '0ms'],
    [410, '410ms'],
    [999.6, '1000ms'],
    [2_000, '2s'],
    [2_100, '2.1s'],
    [31_400, '31.4s'],
    [60_000, '1m'],
    [72_000, '1m12s'],
    [3_780_000, '1h3m'],
    [-1_500, '-1.5s'],
  ])('formats %d ms as %s', (input, expected) => {
    expect(formatDuration(input)).toBe(expected)
  })
})
