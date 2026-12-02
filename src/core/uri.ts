import { DyeConfigError } from './errors'

/** The schemes YAML targets and `dye tail` accept (spec §8.2). */
export const SCHEMES = ['kinesis', 'sqs', 'sns', 's3', 'dynamodb', 'eventbridge', 'logs'] as const
export type Scheme = (typeof SCHEMES)[number]

export interface ParsedTarget {
  scheme: Scheme
  /** A name or ARN. */
  name: string
  /** S3 only: the object key after the bucket. */
  key?: string
}

/**
 * Parses `kinesis://orders-in`, `sns://arn:aws:sns:…`, `s3://bucket/incoming/x.json` and the like
 * (spec §8.2). Returns undefined for a value without `://`, which is a flow name.
 */
export function parseTarget(value: string): ParsedTarget | undefined {
  const at = value.indexOf('://')
  if (at === -1) return undefined
  const scheme = value.slice(0, at)
  const rest = value.slice(at + 3)
  if (!(SCHEMES as readonly string[]).includes(scheme)) {
    throw new DyeConfigError(
      `"${value}" has an unknown scheme "${scheme}://". Use one of ${SCHEMES.map((s) => `${s}://`).join(', ')}.`,
    )
  }
  if (rest === '') throw new DyeConfigError(`"${value}" needs a name after ${scheme}://.`)
  if (scheme === 's3') {
    const slash = rest.indexOf('/')
    const name = slash === -1 ? rest : rest.slice(0, slash)
    const key = slash === -1 ? '' : rest.slice(slash + 1)
    return { scheme, name, ...(key ? { key } : {}) }
  }
  return { scheme: scheme as Scheme, name: rest }
}
