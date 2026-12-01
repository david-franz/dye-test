import { getRandomValues, randomUUID } from 'node:crypto'
import { userInfo } from 'node:os'
import { DyeConfigError } from '../errors'

export type DyeFormat = 'dye' | 'uuid' | 'uuidv7' | 'ulid' | 'numeric'

/** How a dye is generated (spec §6). A function must return a unique string. */
export type DyeSpec = { format?: DyeFormat; digits?: number } | (() => string)

const CROCKFORD = '0123456789abcdefghjkmnpqrstvwxyz'

/** A lowercase ULID: 10 characters of time, 16 of randomness. */
export function ulid(now: number = Date.now()): string {
  let time = ''
  let t = now
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD.charAt(t % 32) + time
    t = Math.floor(t / 32)
  }
  let random = ''
  for (const byte of getRandomValues(new Uint8Array(16))) random += CROCKFORD.charAt(byte % 32)
  return time + random
}

/** A version 7 (time-ordered) UUID. */
export function uuidv7(now: number = Date.now()): string {
  const bytes = getRandomValues(new Uint8Array(16))
  const time = BigInt(now)
  for (let i = 0; i < 6; i++) bytes[i] = Number((time >> BigInt(8 * (5 - i))) & 0xffn)
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** A random number with `digits` digits and no leading zero. */
export function numericId(digits = 12): string {
  if (!Number.isInteger(digits) || digits < 6 || digits > 30) {
    throw new DyeConfigError(`A numeric dye needs between 6 and 30 digits, got ${digits}.`)
  }
  let out = ''
  while (out.length < digits) {
    for (const byte of getRandomValues(new Uint8Array(digits))) {
      if (byte >= 250) continue // keep the distribution even
      const digit = byte % 10
      if (out.length === 0 && digit === 0) continue
      out += String(digit)
      if (out.length === digits) break
    }
  }
  return out
}

/**
 * Generates a dye. The default format is `dye-<ulid>`, or `dye-<name>-<ulid>` for named dyes,
 * which is easy to recognise and allows the SNS prefix filter (spec §9.3).
 */
export function generateDye(name: string | undefined, spec: DyeSpec = {}): string {
  if (typeof spec === 'function') {
    const value = spec()
    if (typeof value !== 'string' || value === '') {
      throw new DyeConfigError(
        `The dye function for "${name ?? 'dye'}" must return a non-empty string.`,
      )
    }
    return value
  }
  switch (spec.format ?? 'dye') {
    case 'dye':
      return name ? `dye-${slug(name)}-${ulid()}` : `dye-${ulid()}`
    case 'uuid':
      return randomUUID()
    case 'uuidv7':
      return uuidv7()
    case 'ulid':
      return ulid()
    case 'numeric':
      return numericId(spec.digits)
    default:
      throw new DyeConfigError(
        `Unknown dye format "${String(spec.format)}". Use dye, uuid, uuidv7, ulid or numeric.`,
      )
  }
}

/** Lowercase, `[a-z0-9]` only, at most 12 characters (spec §6). */
export function sanitizeOwner(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 12)
  return cleaned || 'anon'
}

/** The OS username, sanitised; `anon` if it can't be read. */
export function defaultOwner(): string {
  try {
    return sanitizeOwner(userInfo().username)
  } catch {
    return 'anon'
  }
}

/** `<owner>-<ulid>` plus the short id shown in output (the last 6 characters). */
export function createRunId(owner: string): { id: string; short: string } {
  const id = `${sanitizeOwner(owner)}-${ulid()}`
  return { id, short: id.slice(-6) }
}

function slug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'dye'
  )
}
