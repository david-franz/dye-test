// The M2 exit check (docs/plans/m2.md): through the public API, against LocalStack, a test puts
// orders into a pipeline by flow name, follows them to DynamoDB and S3 with lookups, sees where a
// broken pipeline got stuck, and cleans up what it wrote itself.
//
// The "application" is an order service running in this process, built only from LocalStack
// services: it reads an SQS queue (which an SNS topic also feeds), stores each order in DynamoDB,
// then writes a receipt to S3. No Lambdas needed.

import { setTimeout as delay } from 'node:timers/promises'
import { PutItemCommand } from '@aws-sdk/client-dynamodb'
import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { DeleteMessageCommand, ReceiveMessageCommand } from '@aws-sdk/client-sqs'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { dynamodb, kinesis, s3, sns, sqs } from '../../src/aws/index'
import { clearConfigCache } from '../../src/core/config/load'
import { formatRun } from '../../src/core/trace/format'
import { DyeTimeoutError, defineFlow, dye } from '../../src/index'
import { endpoint, localstackResources, plain, REGION } from '../helpers/localstack'
import { configSource, makeTempDir, type TempDir } from '../helpers/temp'

const res = localstackResources('m2exit')
let dir: TempDir
let service: OrderService

const orders = defineFlow('orders', {
  sources: {
    ordersIn: sqs.queue(({ vars }) => vars.ordersQueue as string),
    orderEvents: sns.topic(({ vars }) => vars.orderEvents as string),
  },
  checkpoints: {
    stored: dynamodb.table(({ vars }) => vars.ordersTable as string, {
      key: ({ dye }) => ({ orderId: dye }),
      timestampFrom: '$.storedAt',
      after: 'ordersIn',
    }),
    receipt: s3.bucket(({ vars }) => vars.receipts as string, {
      key: ({ dye }) => `receipts/${dye}.json`,
      after: 'stored',
    }),
  },
})

interface OrderService {
  skipReceipts: boolean
  stop(): Promise<void>
}

/** The system under test: SQS in, DynamoDB and S3 out. dye-test never touches its code. */
function startOrderService(names: {
  queueUrl: string
  table: string
  bucket: string
}): OrderService {
  const state = { running: true, skipReceipts: false }
  const loop = (async () => {
    while (state.running) {
      const { Messages = [] } = await plain.sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: names.queueUrl,
          WaitTimeSeconds: 1,
          MaxNumberOfMessages: 10,
        }),
      )
      for (const message of Messages) {
        const order = JSON.parse(message.Body ?? '{}') as { orderId: string; qty: number }
        await plain.dynamodb.send(
          new PutItemCommand({
            TableName: names.table,
            Item: {
              orderId: { S: order.orderId },
              qty: { N: String(order.qty) },
              status: { S: 'STORED' },
              storedAt: { S: new Date().toISOString() },
            },
          }),
        )
        if (!state.skipReceipts) {
          await delay(200)
          await plain.s3.send(
            new PutObjectCommand({
              Bucket: names.bucket,
              Key: `receipts/${order.orderId}.json`,
              Body: JSON.stringify({ orderId: order.orderId, total: order.qty * 10 }),
              ContentType: 'application/json',
            }),
          )
        }
        await plain.sqs.send(
          new DeleteMessageCommand({
            QueueUrl: names.queueUrl,
            ReceiptHandle: message.ReceiptHandle,
          }),
        )
      }
    }
  })()
  return {
    get skipReceipts() {
      return state.skipReceipts
    },
    set skipReceipts(value) {
      state.skipReceipts = value
    },
    async stop() {
      state.running = false
      await loop
    },
  }
}

const vars: Record<string, string> = {}

beforeAll(async () => {
  const [queue, table, bucket, topic, stream, uploads, direct] = await Promise.all([
    res.queue('orders'),
    res.table('orders', { pk: 'orderId' }),
    res.bucket('receipts'),
    res.topic('order-events'),
    res.stream('orders-in'),
    res.bucket('uploads'),
    res.table('direct', { pk: 'id' }),
  ])
  await res.subscribe(topic.arn, queue, { raw: true })
  Object.assign(vars, {
    ordersQueue: queue.name,
    orderEvents: topic.name,
    ordersTable: table,
    receipts: bucket,
    stream: stream.name,
    uploads,
    direct,
  })
  service = startOrderService({ queueUrl: queue.url, table, bucket })

  dir = await makeTempDir()
  clearConfigCache()
  const config = {
    environments: { local: { region: REGION, localstack: { endpoint }, vars } },
    defaultEnvironment: 'local',
    allowedAccounts: [],
  }
  vi.stubEnv('DYE_CONFIG', await dir.write('dye.config.ts', configSource(config)))
  vi.stubEnv('DYE_ENV', '')
}, 120_000)

afterAll(async () => {
  await service?.stop()
  vi.unstubAllEnvs()
  await dir?.remove()
  await res.destroy()
})

describe('M2 exit check', () => {
  it('follows an order from the queue to the table and the bucket', async () => {
    const result = await dye.run(orders, async (run) => {
      await run.put('ordersIn', { orderId: run.dye, qty: 2 })
      const stored = await run.reach('stored', { match: { body: { status: 'STORED' } } })
      const receipt = await run.reach('receipt', { match: { body: { total: 20 } } })
      return { stored, receipt }
    })
    const { stored, receipt } = result.value
    expect(stored.body).toMatchObject({ qty: 2, status: 'STORED' })
    expect(stored.at).toMatchObject({ clock: 'aws', precisionMs: 1, source: 'item $.storedAt' })
    expect(receipt.at).toMatchObject({ clock: 'aws', precisionMs: 500, source: 's3 LastModified' })
    expect(receipt.meta).toMatchObject({ contentType: 'application/json' })

    expect(result.trace.entries.map((e) => [e.id, e.kind, e.status, e.after])).toEqual([
      ['ordersIn', 'put', 'ok', undefined],
      ['stored', 'reach', 'ok', 'ordersIn'],
      ['receipt', 'reach', 'ok', 'stored'],
    ])
    const trace = formatRun(result.report)
    expect(trace).toContain('LocalStack: timings don’t reflect AWS')
    expect(trace).toMatch(new RegExp(`\\n {2}ordersIn +put sqs ${vars.ordersQueue} +\\+\\d`))
    expect(trace).toMatch(new RegExp(`\\n {2}stored +dynamodb ${vars.ordersTable} .*from ordersIn`))
    expect(trace).toMatch(new RegExp(`\\n {2}receipt +s3 ${vars.receipts} .*from stored`))
  })

  it('follows an order published to SNS', async () => {
    const { value } = await dye.run(orders, async (run) => {
      await run.put('orderEvents', { orderId: run.dye, qty: 1 })
      return run.reach('stored')
    })
    expect(value.body).toMatchObject({ qty: 1, status: 'STORED' })
  })

  it('says where the pipeline got stuck, and what it saw there', async () => {
    service.skipReceipts = true
    let dyeValue = ''
    try {
      const error = (await dye
        .run(orders, async (run) => {
          dyeValue = run.dye
          await run.put('ordersIn', { orderId: run.dye, qty: 3 })
          await run.reach('stored')
          await run.reach('receipt', { within: '2s' })
        })
        .catch((e: unknown) => e)) as Error
      expect(error).toBeInstanceOf(DyeTimeoutError)
      expect(error.message).toMatch(/^reach "receipt" not reached within 2s \(\d+ tries\)\n/)
      expect(error.message).toContain(
        `last state: no object at s3://${vars.receipts}/receipts/${dyeValue}.json`,
      )
      expect(error.message).toContain('stuck between stored and receipt')
    } finally {
      service.skipReceipts = false
    }
  })

  it('reports what it found when it does not match', async () => {
    const error = (await dye
      .run(orders, async (run) => {
        await run.put('ordersIn', { orderId: run.dye, qty: 1 })
        await run.reach('stored', { match: { body: { status: 'SHIPPED' } }, within: '2s' })
      })
      .catch((e: unknown) => e)) as Error
    expect(error.message).toContain(
      'last state: found, but body.status: expected "SHIPPED", got "STORED"',
    )
    expect(error.message).toContain('stuck between ordersIn and stored')
  })

  it('puts to Kinesis, S3 and DynamoDB, finds its own writes, and cleans them up', async () => {
    const uploads = s3.bucket(vars.uploads ?? '', { key: ({ dye }) => `incoming/${dye}.json` })
    const direct = dynamodb.table(vars.direct ?? '', { key: ({ dye }) => ({ id: dye }) })
    const { value } = await dye.run(async (run) => {
      const put = await run.put(kinesis.stream(vars.stream ?? ''), { orderId: run.dye })
      await run.put(uploads, { orderId: run.dye })
      await run.put(direct, { id: run.dye, qty: 4 })
      const object = await run.reach(uploads, { match: { body: { orderId: run.dye } } })
      const item = await run.reach(direct)
      expect(object.attributes['dye-test-run']).toBe(run.id)
      expect(item.body).toEqual({ id: run.dye, qty: 4 })
      return { at: put.at, dye: run.dye }
    })
    expect(value.at.clock).toBe('aws')

    const head = await plain.s3
      .send(new HeadObjectCommand({ Bucket: vars.uploads, Key: `incoming/${value.dye}.json` }))
      .then(
        () => 200,
        (e: { $metadata?: { httpStatusCode?: number } }) => e.$metadata?.httpStatusCode,
      )
    expect(head).toBe(404)
    await expect(
      dye.run((run) => run.reach(direct, { key: { id: value.dye }, within: '500ms' })),
    ).rejects.toThrow(`last state: no item with key {"id":"${value.dye}"}`)
  })
})
