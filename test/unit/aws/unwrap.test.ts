import { describe, expect, it } from 'vitest'
import { toObservations } from '../../../src/aws/logs/tap'
import { unwrap } from '../../../src/aws/logs/unwrap'

const DYE = 'dye-01jy3k8q9x4m2b7c5d6e8f9g0h'
const TOPIC = 'arn:aws:sns:us-east-1:111111111111:order-events'

/** An SNS envelope, as SQS delivers it without raw delivery. */
const envelope = (message: unknown, id = 'sns-1') => ({
  Type: 'Notification',
  MessageId: id,
  TopicArn: TOPIC,
  Message: JSON.stringify(message),
  MessageAttributes: { kind: { Type: 'String', Value: 'order' } },
})

/** An SQS record, as Lambda receives it. */
const sqsRecord = (body: unknown, id = 'sqs-1') => ({
  messageId: id,
  eventSource: 'aws:sqs',
  body: typeof body === 'string' ? body : JSON.stringify(body),
  messageAttributes: { source: { stringValue: 'yaml', dataType: 'String' } },
})

describe('unwrapping a consumer’s log line', () => {
  it('finds an SNS message a Lambda subscriber logged', () => {
    const line = {
      level: 'INFO',
      message: 'received',
      event: { Records: [{ EventSource: 'aws:sns', Sns: envelope({ orderId: DYE }) }] },
    }
    expect(unwrap('sns', line)).toEqual([
      {
        body: { orderId: DYE },
        attributes: { kind: 'order' },
        layers: ['sns envelope'],
        id: 'sns-1',
      },
    ])
  })

  it('finds it through a subscribed queue, with or without raw delivery', () => {
    const viaQueue = { Records: [sqsRecord(envelope({ orderId: DYE }, 'sns-2'))] }
    expect(unwrap('sns', viaQueue)).toEqual([
      expect.objectContaining({
        body: { orderId: DYE },
        layers: ['sqs record', 'sns envelope'],
        id: 'sns-2',
      }),
    ])
    const raw = { Records: [sqsRecord({ orderId: DYE })] }
    expect(unwrap('sns', raw)).toEqual([
      expect.objectContaining({
        body: { orderId: DYE },
        attributes: { source: 'yaml' },
        layers: ['sqs record'],
      }),
    ])
  })

  it('finds every message of a batch logged in one line', () => {
    const batch = { Records: [sqsRecord({ n: 1 }, 'a'), sqsRecord({ n: 2 }, 'b')] }
    expect(unwrap('sqs', batch).map((m) => [m.id, m.body])).toEqual([
      ['a', { n: 1 }],
      ['b', { n: 2 }],
    ])
  })

  it('finds an EventBridge event’s detail, directly or through a queue', () => {
    const event = {
      id: 'ev-1',
      source: 'orders.service',
      'detail-type': 'OrderPlaced',
      detail: { orderId: DYE },
    }
    expect(unwrap('eventbridge', { event })).toEqual([
      { body: { orderId: DYE }, attributes: {}, layers: ['eventbridge event'], id: 'ev-1' },
    ])
    expect(unwrap('eventbridge', { Records: [sqsRecord(event)] })[0]?.layers).toEqual([
      'sqs record',
      'eventbridge event',
    ])
  })

  it('reads an event logged as a JSON string inside the line', () => {
    const line = { message: 'event', event: JSON.stringify({ Records: [sqsRecord({ id: DYE })] }) }
    expect(unwrap('sqs', line).map((m) => m.body)).toEqual([{ id: DYE }])
  })

  it('finds nothing in a line that only mentions the dye', () => {
    expect(unwrap('sns', `reserved stock for ${DYE}`)).toEqual([])
    expect(unwrap('sns', { orderId: DYE, stage: 'reserved' })).toEqual([])
  })
})

describe('log lines watched in another tap’s place', () => {
  const at = Date.UTC(2026, 11, 2)
  const line = (message: string, id = 'e1') => ({
    eventId: id,
    timestamp: at,
    logStreamName: 's',
    message,
  })

  it('become one observation per message, keyed by the message, so repeats are duplicates', () => {
    const logged = JSON.stringify({ Records: [sqsRecord(envelope({ orderId: DYE }, 'sns-9'))] })
    const [first] = toObservations('/aws/lambda/a', line(logged), at, 'sns')
    const [second] = toObservations('/aws/lambda/b', line(logged, 'e2'), at, 'sns')
    expect(first).toMatchObject({
      key: 'message|sns-9',
      body: { orderId: DYE },
      attributes: { kind: 'order' },
      meta: {
        logGroup: '/aws/lambda/a',
        unwrapped: 'sqs record > sns envelope',
        messageId: 'sns-9',
      },
    })
    expect(second?.key).toBe(first?.key)
  })

  it('stay as logged, marked, when nothing unwraps', () => {
    const [only] = toObservations('/aws/lambda/a', line(`got ${DYE}`), at, 'sns')
    expect(only).toMatchObject({
      key: '/aws/lambda/a|e1',
      body: `got ${DYE}`,
      meta: { unwrapped: false },
    })
    // A logs checkpoint of its own doesn't unwrap at all.
    expect(
      toObservations('/aws/lambda/a', line(`got ${DYE}`), at, undefined)[0]?.meta,
    ).not.toHaveProperty('unwrapped')
  })
})
