import { gunzipSync } from 'node:zlib'
import type { AdapterContext, Decode, PutOptions } from '../core/adapters'
import { DyeConfigError } from '../core/errors'

/** The marker's name: an SQS/SNS message attribute and S3 object metadata (spec §7.3). */
export const MARKER = 'dye-test-run'

/** SQS and SNS-to-SQS deliveries carry at most 10 message attributes. */
const MAX_ATTRIBUTES = 10

/**
 * A payload as bytes, and the content type it implies (spec §7.3): objects as JSON, strings as
 * UTF-8, `Uint8Array` as raw bytes.
 */
export function encodePayload(
  payload: unknown,
  service: string,
): { bytes: Uint8Array; text?: string; contentType: string } {
  if (payload instanceof Uint8Array) {
    return { bytes: payload, contentType: 'application/octet-stream' }
  }
  if (typeof payload === 'string') {
    return {
      bytes: new TextEncoder().encode(payload),
      text: payload,
      contentType: 'text/plain; charset=utf-8',
    }
  }
  if (payload === undefined) {
    throw new DyeConfigError(`A ${service} put needs a payload.`)
  }
  let text: string
  try {
    text = JSON.stringify(payload)
  } catch (error) {
    throw new DyeConfigError(
      `The ${service} payload can't be sent as JSON: ${(error as Error).message}`,
      { cause: error },
    )
  }
  return { bytes: new TextEncoder().encode(text), text, contentType: 'application/json' }
}

/** A payload as text, for services whose message bodies are strings (SQS, SNS). */
export function encodeText(payload: unknown, service: string): string {
  if (payload instanceof Uint8Array) {
    throw new DyeConfigError(
      `${service} message bodies are text, so a Uint8Array payload can't be sent. Send a string or an object, or base64-encode the bytes.`,
    )
  }
  return encodePayload(payload, service).text ?? ''
}

export type StringAttributes = Record<string, { DataType: 'String'; StringValue: string }>

/**
 * Message attributes for SQS and SNS: the caller's, plus the marker when it fits. The marker is left
 * off rather than pushing a message over the 10-attribute limit (spec §7.3).
 */
export function messageAttributes(
  attributes: Readonly<Record<string, string>> | undefined,
  marker: string | false,
  ctx: Pick<AdapterContext, 'log'>,
): StringAttributes | undefined {
  const result: StringAttributes = {}
  for (const [name, value] of Object.entries(attributes ?? {})) {
    if (typeof value !== 'string') {
      throw new DyeConfigError(`Message attribute "${name}" must be a string.`)
    }
    result[name] = { DataType: 'String', StringValue: value }
  }
  if (marker && !(MARKER in result)) {
    if (Object.keys(result).length < MAX_ATTRIBUTES) {
      result[MARKER] = { DataType: 'String', StringValue: marker }
    } else {
      ctx.log.debug(`marker left off: the message already has ${MAX_ATTRIBUTES} attributes`)
    }
  }
  return Object.keys(result).length > 0 ? result : undefined
}

/** Options every source takes; the run handles them. */
const COMMON: readonly (keyof PutOptions)[] = ['id', 'cleanup', 'marker']

/**
 * Refuses options that don't apply to a source, so `delay` on an SNS put fails instead of being
 * quietly ignored.
 */
export function checkPutOptions(
  service: string,
  options: PutOptions,
  allowed: readonly (keyof PutOptions)[],
): void {
  const extra = Object.keys(options).filter(
    (key) =>
      options[key as keyof PutOptions] !== undefined &&
      !COMMON.includes(key as keyof PutOptions) &&
      !allowed.includes(key as keyof PutOptions),
  )
  if (extra.length > 0) {
    const takes = allowed.length > 0 ? `they take ${allowed.join(', ')}` : 'they take no options'
    throw new DyeConfigError(`${service} puts don't take ${extra.join(', ')}: ${takes}.`)
  }
}

/**
 * Turns fetched content into `Observation.body` (spec §7.4). `auto` gives JSON when it parses,
 * otherwise text. Content that can't be decoded as asked is reported, not thrown, so a lookup can
 * keep polling and say what it saw.
 */
export function decodeBody(
  bytes: Uint8Array,
  decode: Decode = 'auto',
): { body: unknown } | { problem: string } {
  const text = () => new TextDecoder().decode(bytes)
  try {
    if (typeof decode === 'function') return { body: decode(bytes) }
    switch (decode) {
      case 'text':
        return { body: text() }
      case 'base64':
        return { body: Buffer.from(bytes).toString('base64') }
      case 'json':
        return parseJson(text(), 'JSON')
      case 'gzip-json':
        return parseJson(new TextDecoder().decode(gunzipSync(bytes)), 'gzipped JSON')
      default: {
        const parsed = parseJson(text(), 'JSON')
        return 'body' in parsed ? parsed : { body: text() }
      }
    }
  } catch (error) {
    return {
      problem: `its content couldn't be decoded (${decodeName(decode)}): ${(error as Error).message}`,
    }
  }
}

function parseJson(text: string, what: string): { body: unknown } | { problem: string } {
  try {
    return { body: JSON.parse(text) }
  } catch {
    return { problem: `its content isn't ${what}` }
  }
}

function decodeName(decode: Decode): string {
  return typeof decode === 'function' ? 'custom decode' : decode
}

/** SDK send options for the run's signal, while the test body runs. */
export function sendOptions(ctx: Pick<AdapterContext, 'signal'>): { abortSignal?: AbortSignal } {
  return ctx.signal ? { abortSignal: ctx.signal } : {}
}
