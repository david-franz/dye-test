import { describe, expect, it } from 'vitest'
import { DyeConfigError } from '../../../src/core/errors'
import {
  createRunId,
  generateDye,
  numericId,
  sanitizeOwner,
  ulid,
  uuidv7,
} from '../../../src/core/run/ids'

const ULID = /^[0-9a-hjkmnp-tv-z]{26}$/

describe('ulid', () => {
  it('is 26 lowercase Crockford characters', () => {
    expect(ulid()).toMatch(ULID)
  })

  it('sorts by time', () => {
    const earlier = ulid(Date.UTC(2026, 0, 1)).slice(0, 10)
    const later = ulid(Date.UTC(2026, 0, 2)).slice(0, 10)
    expect(earlier < later).toBe(true)
  })

  it('is unique', () => {
    expect(new Set(Array.from({ length: 1000 }, () => ulid())).size).toBe(1000)
  })
})

describe('uuidv7', () => {
  it('has the v7 layout and encodes the time', () => {
    const now = Date.UTC(2026, 11, 1)
    const id = uuidv7(now)
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(Number.parseInt(id.replace(/-/g, '').slice(0, 12), 16)).toBe(now)
  })
})

describe('numericId', () => {
  it('has the requested number of digits and no leading zero', () => {
    for (let i = 0; i < 200; i++) {
      const id = numericId(8)
      expect(id).toMatch(/^[1-9]\d{7}$/)
    }
    expect(numericId()).toHaveLength(12)
  })

  it('rejects unreasonable lengths', () => {
    expect(() => numericId(3)).toThrow(DyeConfigError)
    expect(() => numericId(31)).toThrow(DyeConfigError)
  })
})

describe('generateDye', () => {
  it('defaults to dye-<ulid>, with the name for named dyes', () => {
    expect(generateDye(undefined)).toMatch(/^dye-[0-9a-z]{26}$/)
    expect(generateDye('SKU item')).toMatch(/^dye-sku-item-[0-9a-z]{26}$/)
  })

  it('supports the other formats', () => {
    expect(generateDye('order', { format: 'uuid' })).toMatch(/^[0-9a-f-]{36}$/)
    expect(generateDye('order', { format: 'uuidv7' })).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/)
    expect(generateDye('order', { format: 'ulid' })).toMatch(ULID)
    expect(generateDye('order', { format: 'numeric', digits: 9 })).toMatch(/^[1-9]\d{8}$/)
  })

  it('calls a function spec, and insists on a string', () => {
    expect(generateDye('x', () => 'custom-1')).toBe('custom-1')
    expect(() => generateDye('x', () => '')).toThrow('must return a non-empty string')
  })

  it('rejects unknown formats', () => {
    expect(() => generateDye('x', { format: 'nope' as never })).toThrow('Unknown dye format "nope"')
  })
})

describe('owners and run ids', () => {
  it('sanitises owners to 12 lowercase alphanumerics', () => {
    expect(sanitizeOwner('David.Franz-NZ_2026!')).toBe('davidfranznz')
    expect(sanitizeOwner('***')).toBe('anon')
  })

  it('builds <owner>-<ulid> with a 6-character short id', () => {
    const { id, short } = createRunId('Dev User')
    expect(id).toMatch(/^devuser-[0-9a-z]{26}$/)
    expect(short).toBe(id.slice(-6))
  })
})
