// M2 step 2 against LocalStack: every source puts what the test reads back with plain SDK calls.

import { GetItemCommand } from '@aws-sdk/client-dynamodb'
import { GetObjectCommand } from '@aws-sdk/client-s3'
import type { Message } from '@aws-sdk/client-sqs'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { dynamodb, eventbridge, kinesis, s3, sns, sqs } from '../../src/aws/index'
import { clearConfigCache } from '../../src/core/config/load'
import { DyeConfigError } from '../../src/core/errors'
import { dye } from '../../src/index'
import { recordAwsCommands } from '../helpers/aws-recorder'
import {
  endpoint,
  localstackResources,
  plain,
  type Queue,
  REGION,
  receivePlain,
} from '../helpers/localstack'
import { configSource, makeTempDir, type TempDir } from '../helpers/temp'

const res = localstackResources('sources')
let dir: TempDir
let queue: Queue
let fifo: Queue
let topicArn: string
let topicCopy: Queue
let stream: string
let bucket: string
let table: string
let bus: { name: string; arn: string }
let busCopy: Queue

beforeAll(async () => {
  ;[queue, fifo, stream, bucket, table] = await Promise.all([
    res.queue('orders'),
    res.queue('orders.fifo'),
    res.stream('orders-in').then((s) => s.name),
    res.bucket('uploads'),
    res.table('orders', { pk: 'id' }),
  ])
  topicArn = (await res.topic('order-events')).arn
  topicCopy = await res.queue('order-events-copy')
  await res.subscribe(topicArn, topicCopy)
  bus = await res.bus('orders')
  busCopy = await res.queue('orders-bus-copy')
  await res.rule(bus.name, { source: ['dye-test.it'] }, busCopy)

  dir = await makeTempDir()
  clearConfigCache()
  const config = {
    environments: { local: { region: REGION, localstack: { endpoint } } },
    defaultEnvironment: 'local',
    allowedAccounts: [],
  }
  vi.stubEnv('DYE_CONFIG', await dir.write('dye.config.ts', configSource(config)))
  vi.stubEnv('DYE_ENV', '')
}, 120_000)

afterAll(async () => {
  vi.unstubAllEnvs()
  await dir.remove()
  await res.destroy()
})

/** Waits for the next message on a queue, as test plumbing. */
async function nextMessage(url: string): Promise<Message> {
  for (let i = 0; i < 5; i++) {
    const [message] = await receivePlain(url, 2)
    if (message) return message
  }
  throw new Error(`no message on ${url}`)
}

describe('SQS', () => {
  it('sends the payload with the marker and attributes', async () => {
    const { value } = await dye.run(async (run) => ({
      run: { id: run.id, dye: run.dye },
      put: await run.put(
        sqs.queue(queue.name),
        { orderId: run.dye },
        { attributes: { kind: 'order' } },
      ),
      label: run.trace.entries.at(-1)?.label,
    }))
    const message = await nextMessage(queue.url)
    expect(JSON.parse(message.Body ?? '')).toEqual({ orderId: value.run.dye })
    expect(message.MessageAttributes?.['dye-test-run']?.StringValue).toBe(value.run.id)
    expect(message.MessageAttributes?.kind?.StringValue).toBe('order')
    expect(value.put.meta.messageId).toBe(message.MessageId)
    expect(value.label).toBe(`put sqs ${queue.name}`)
  })

  it('groups FIFO messages by the dye', async () => {
    const { value: runDye } = await dye.run(async (run) => {
      await run.put(sqs.queue(fifo.arn), 'hello')
      return run.dye
    })
    const message = await nextMessage(fifo.url)
    expect(message.Body).toBe('hello')
    expect(message.Attributes?.MessageGroupId).toBe(runDye)
  })

  it('looks each queue up once per session', async () => {
    const second = await res.queue('second')
    const recorder = recordAwsCommands()
    for (let i = 0; i < 2; i++) await dye.run((run) => run.put(sqs.queue(second.name), 'x'))
    recorder.stop()
    expect(recorder.names()).toEqual(['sqs:GetQueueUrl', 'sqs:SendMessage', 'sqs:SendMessage'])
  })
})

describe('SNS', () => {
  it('publishes with the marker, which subscribers receive', async () => {
    const { value } = await dye.run(async (run) => {
      await run.put(sns.topic(topicArn), { orderId: run.dye }, { subject: 'OrderPlaced' })
      return { id: run.id, dye: run.dye }
    })
    const envelope = JSON.parse((await nextMessage(topicCopy.url)).Body ?? '') as {
      Message: string
      Subject: string
      MessageAttributes: Record<string, { Value: string }>
    }
    expect(JSON.parse(envelope.Message)).toEqual({ orderId: value.dye })
    expect(envelope.Subject).toBe('OrderPlaced')
    expect(envelope.MessageAttributes['dye-test-run']?.Value).toBe(value.id)
  })

  it('publishes to FIFO topics', async () => {
    const fifoTopic = await res.topic('order-events.fifo')
    const { value } = await dye.run((run) => run.put(sns.topic(fifoTopic.name), 'x'))
    expect(value.meta).toMatchObject({
      messageId: expect.any(String),
      sequenceNumber: expect.any(String),
    })
  })
})

describe('Kinesis', () => {
  it("records Kinesis's own arrival time by reading the record back", async () => {
    const before = Date.now()
    const { value } = await dye.run(async (run) => ({
      readback: await run.put(kinesis.stream(stream), { orderId: run.dye }),
      local: await run.put(kinesis.stream(stream), 'x', { readback: false }),
      dye: run.dye,
    }))
    expect(value.readback.at).toMatchObject({ clock: 'aws', precisionMs: 1 })
    expect(Math.abs(value.readback.at.ms - before)).toBeLessThan(10_000)
    expect(value.readback.meta).toMatchObject({
      shardId: expect.stringMatching(/^shardId-/),
      partitionKey: value.dye,
    })
    expect(value.readback.meta.readback).toBeUndefined()
    expect(value.local.at.clock).toBe('local')
  })

  it('names a stream that does not exist, with the trace', async () => {
    const error = (await dye
      .run((run) => run.put(kinesis.stream(`${res.prefix}-missing`), 'x'))
      .catch((e: unknown) => e)) as Error
    expect(error).toBeInstanceOf(DyeConfigError)
    expect(error.message).toContain(`Stream ${res.prefix}-missing doesn't exist (kinesis:PutRecord`)
    expect(error.message).toContain(`stuck at ${res.prefix}-missing`)
  })
})

describe('S3', () => {
  it("puts the object at the bucket's key, with the marker metadata", async () => {
    const uploads = s3.bucket(bucket, { key: ({ dye }) => `incoming/${dye}.json` })
    // Read back inside the run: cleanup deletes the object when the run ends.
    await dye.run(async (run) => {
      await run.put(uploads, { orderId: run.dye })
      const object = await plain.s3.send(
        new GetObjectCommand({ Bucket: bucket, Key: `incoming/${run.dye}.json` }),
      )
      expect(JSON.parse((await object.Body?.transformToString()) ?? '')).toEqual({
        orderId: run.dye,
      })
      expect(object.ContentType).toBe('application/json')
      expect(object.Metadata?.['dye-test-run']).toBe(run.id)
    })
  })
})

describe('DynamoDB', () => {
  // Read back inside the run: cleanup deletes the item when the run ends.
  const itemOf = async (id: string) =>
    (await plain.dynamodb.send(new GetItemCommand({ TableName: table, Key: { id: { S: id } } })))
      .Item

  it('puts the item', async () => {
    await dye.run(async (run) => {
      await run.put(dynamodb.table(table), { id: run.dye, qty: 2, note: undefined })
      expect(await itemOf(run.dye)).toEqual({ id: { S: run.dye }, qty: { N: '2' } })
    })
  })

  it('accepts a table ARN', async () => {
    const arn = `arn:aws:dynamodb:${REGION}:000000000000:table/${table}`
    await dye.run(async (run) => {
      await run.put(dynamodb.table(arn), { id: run.dye })
      expect((await itemOf(run.dye))?.id?.S).toBe(run.dye)
    })
  })
})

describe('EventBridge', () => {
  it("puts an event whose detail is the payload, which the bus's rules deliver", async () => {
    const { value } = await dye.run(async (run) => ({
      dye: run.dye,
      put: await run.put(
        eventbridge.bus(bus.name),
        { orderId: run.dye, qty: 2 },
        { source: 'dye-test.it', detailType: 'OrderPlaced' },
      ),
      label: run.trace.entries.at(-1)?.label,
    }))
    const event = JSON.parse((await nextMessage(busCopy.url)).Body ?? '') as {
      id: string
      source: string
      'detail-type': string
      detail: unknown
    }
    expect(event).toMatchObject({
      id: value.put.meta.eventId,
      source: 'dye-test.it',
      'detail-type': 'OrderPlaced',
      detail: { orderId: value.dye, qty: 2 },
    })
    expect(value.label).toBe(`put eventbridge ${bus.name}`)
  })

  it('takes the bus by ARN, and refuses a put without source and detailType', async () => {
    await dye.run((run) =>
      run.put(
        eventbridge.bus(bus.arn),
        { orderId: run.dye },
        { source: 'dye-test.it', detailType: 'X' },
      ),
    )
    expect(JSON.parse((await nextMessage(busCopy.url)).Body ?? '')).toMatchObject({
      'detail-type': 'X',
    })
    const error = await dye
      .run((run) => run.put(eventbridge.bus(bus.name), { orderId: run.dye }))
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DyeConfigError)
  })
})
