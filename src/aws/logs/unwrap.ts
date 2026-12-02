// Turning a consumer's log line back into the message it received (spec §9.9). A Lambda that logs
// its whole event logs the layers AWS wrapped around the message: the SQS record, the SNS envelope,
// the EventBridge event. Unwrapping them lets a checkpoint seen through logs use the same
// `correlate` and `match` as the resource itself.

/** What a checkpoint observes when it falls back to logs. */
export type UnwrapKind = 'sns' | 'sqs' | 'eventbridge'

/** One message found in a log line. */
export interface Unwrapped {
  body: unknown
  attributes: Record<string, string>
  /** Which layers were peeled off, outermost first: `sqs record`, `sns envelope`. */
  layers: string[]
  /** SNS message id, SQS message id or EventBridge event id, for duplicates. */
  id?: string
}

const MAX_DEPTH = 8

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** A message body as published: JSON when it parses as an object or array, else its text. */
function decode(text: unknown): unknown {
  if (typeof text !== 'string') return text
  const trimmed = text.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed)
    } catch {
      return text
    }
  }
  return text
}

/** `{ name: { Type, Value } }` (SNS) or `{ name: { stringValue } }` (SQS) → `{ name: value }`. */
function flatten(attributes: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, raw] of Object.entries(record(attributes) ?? {})) {
    const value = record(raw)
    const text = value?.Value ?? value?.stringValue ?? value?.StringValue
    if (text !== undefined) out[name] = String(text)
  }
  return out
}

/**
 * An SNS envelope, as SQS delivers it (`Type`, `Message`, `TopicArn`) or as Lambda receives it
 * from a topic (`Records[].Sns`, same fields).
 */
function snsEnvelope(value: Record<string, unknown>): Unwrapped | undefined {
  if (value.Type !== 'Notification' || typeof value.Message !== 'string') return undefined
  return {
    body: decode(value.Message),
    attributes: flatten(value.MessageAttributes),
    layers: ['sns envelope'],
    ...(typeof value.MessageId === 'string' ? { id: value.MessageId } : {}),
  }
}

/** An SQS record as Lambda receives it: `{ eventSource: 'aws:sqs', body, messageAttributes }`. */
function sqsRecord(value: Record<string, unknown>): Unwrapped | undefined {
  if (value.eventSource !== 'aws:sqs' || value.body === undefined) return undefined
  return {
    body: decode(value.body),
    attributes: flatten(value.messageAttributes),
    layers: ['sqs record'],
    ...(typeof value.messageId === 'string' ? { id: value.messageId } : {}),
  }
}

/** An EventBridge event: `{ source, 'detail-type', detail }`. */
function eventbridgeEvent(value: Record<string, unknown>): Unwrapped | undefined {
  if (typeof value['detail-type'] !== 'string' || !('detail' in value)) return undefined
  return {
    body: value.detail,
    attributes: {},
    layers: ['eventbridge event'],
    ...(typeof value.id === 'string' ? { id: value.id } : {}),
  }
}

/** The message `kind` describes, from one layer found in a log line. */
function peel(kind: UnwrapKind, value: Record<string, unknown>): Unwrapped | undefined {
  if (kind === 'eventbridge') {
    const event = eventbridgeEvent(value)
    if (event) return event
    // A rule targeting a queue: the event is the SQS message's body.
    const message = sqsRecord(value)
    const inner = record(message?.body)
    const nested = inner ? eventbridgeEvent(inner) : undefined
    return nested && message
      ? { ...nested, layers: [...message.layers, ...nested.layers] }
      : undefined
  }
  if (kind === 'sns') {
    const sns = snsEnvelope(record(value.Sns) ?? value)
    if (sns) return sns
    // A queue subscribed to the topic, without raw delivery: the envelope is the SQS body.
    const message = sqsRecord(value)
    const inner = record(message?.body)
    const nested = inner ? snsEnvelope(inner) : undefined
    if (nested && message) return { ...nested, layers: [...message.layers, ...nested.layers] }
    // With raw delivery, the SQS body is the message itself.
    return message
  }
  return sqsRecord(value)
}

/**
 * Every message of `kind` in a log line's body: none when the consumer didn't log its event, one
 * for a single message, several for a batch (an SQS batch logged in one line).
 */
export function unwrap(kind: UnwrapKind, body: unknown): Unwrapped[] {
  const found: Unwrapped[] = []
  const visit = (value: unknown, depth: number) => {
    if (depth > MAX_DEPTH) return
    // An event logged as a JSON string inside a structured line.
    if (typeof value === 'string') {
      const parsed = decode(value)
      if (parsed !== value) visit(parsed, depth + 1)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }
    const object = record(value)
    if (!object) return
    const message = peel(kind, object)
    if (message) {
      found.push(message)
      return
    }
    for (const child of Object.values(object)) visit(child, depth + 1)
  }
  visit(body, 0)
  return found
}
