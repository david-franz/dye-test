import { gzipSync } from 'node:zlib'
import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'
import { afterEach, describe, expect, it } from 'vitest'
import { dynamodbAdapter, timeFromItem } from '../../../src/aws/dynamodb'
import { decodeBody } from '../../../src/aws/encode'
import { s3Adapter } from '../../../src/aws/s3'
import type { AdapterContext, Resolved } from '../../../src/core/adapters'
import { DyeConfigError } from '../../../src/core/errors'
import { createLogger } from '../../../src/core/log'
import { FakeClock } from '../../helpers/fake-clock'

function context(): AdapterContext {
  return {
    environment: {
      name: 'dev',
      region: 'ap-southeast-2',
      accountId: '111111111111',
      localstack: false,
    },
    vars: {},
    awsConfig: {
      region: 'ap-southeast-2',
      credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
    },
    account: '111111111111',
    partition: 'aws',
    guard: { assertArn: () => {} },
    log: createLogger('silent'),
    clock: new FakeClock(),
  }
}

const target = (service: string, name: string): Resolved => ({
  service,
  name,
  target: name,
  account: '111111111111',
  region: 'ap-southeast-2',
  fifo: false,
})

const bytes = (text: string) => new TextEncoder().encode(text)
const body = (data: Uint8Array) => ({ transformToByteArray: async () => data }) as never
const sdkError = (name: string, status: number) =>
  Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } })

const s3 = mockClient(S3Client)
const documents = mockClient(DynamoDBDocumentClient)
afterEach(() => {
  s3.reset()
  documents.reset()
})

describe('decodeBody', () => {
  it('decodes as asked', () => {
    expect(decodeBody(bytes('{"a":1}'))).toEqual({ body: { a: 1 } })
    expect(decodeBody(bytes('plain'))).toEqual({ body: 'plain' })
    expect(decodeBody(bytes('{"a":1}'), 'text')).toEqual({ body: '{"a":1}' })
    expect(decodeBody(bytes('hi'), 'base64')).toEqual({ body: 'aGk=' })
    expect(decodeBody(gzipSync(bytes('{"z":true}')), 'gzip-json')).toEqual({ body: { z: true } })
    expect(decodeBody(bytes('a,b'), (b) => new TextDecoder().decode(b).split(','))).toEqual({
      body: ['a', 'b'],
    })
  })

  it("reports content it can't decode rather than throwing", () => {
    expect(decodeBody(bytes('not json'), 'json')).toEqual({ problem: "its content isn't JSON" })
    expect(decodeBody(bytes('not gzip'), 'gzip-json')).toMatchObject({
      problem: expect.stringMatching(/^its content couldn't be decoded \(gzip-json\): /),
    })
  })
})

describe('timeFromItem', () => {
  it('reads epoch seconds, epoch milliseconds and ISO strings', () => {
    const ms = Date.UTC(2026, 11, 1, 0, 0, 1)
    // Whole seconds are truncated, so the time is the middle of that second, ±500 ms.
    expect(timeFromItem({ at: ms / 1000 }, 'at')).toEqual({
      ms: ms + 500,
      clock: 'aws',
      precisionMs: 500,
      source: 'item $.at',
    })
    expect(timeFromItem({ at: ms + 234 }, '$.at')).toMatchObject({ ms: ms + 234, precisionMs: 1 })
    expect(timeFromItem({ at: String(ms) }, 'at')).toMatchObject({ ms, precisionMs: 1 })
    expect(timeFromItem({ at: '2026-12-01T00:00:01.234Z' }, 'at')).toMatchObject({
      ms: ms + 234,
      precisionMs: 1,
    })
    expect(timeFromItem({ at: '2026-12-01T00:00:01Z' }, 'at')).toMatchObject({
      ms: ms + 500,
      precisionMs: 500,
    })
    expect(timeFromItem({ meta: { at: ms } }, '$.meta.at')).toMatchObject({ ms })
  })

  it('gives up on anything else', () => {
    expect(timeFromItem({}, 'at')).toBeUndefined()
    expect(timeFromItem({ at: 'yesterday' }, 'at')).toBeUndefined()
    expect(timeFromItem({ at: true }, 'at')).toBeUndefined()
  })
})

describe('s3 lookups', () => {
  const bucket = target('s3', 'receipts')
  const modified = new Date('2026-12-01T00:00:05Z')

  it("checks the object's metadata without fetching it, unless match needs the content", async () => {
    s3.on(HeadObjectCommand).resolves({
      LastModified: modified,
      ETag: '"e"',
      ContentType: 'application/json',
      ContentLength: 7,
      Metadata: { 'dye-test-run': 'r1' },
    })
    const result = await s3Adapter.lookup(context(), bucket, { key: 'r/1.json', withBody: false })
    expect(s3.commandCalls(HeadObjectCommand)[0]?.args[0].input).toEqual({
      Bucket: 'receipts',
      Key: 'r/1.json',
    })
    expect(s3.commandCalls(GetObjectCommand)).toHaveLength(0)
    expect(result).toEqual({
      found: true,
      observation: {
        body: undefined,
        attributes: { 'dye-test-run': 'r1' },
        meta: {
          bucket: 'receipts',
          key: 'r/1.json',
          etag: '"e"',
          contentType: 'application/json',
          size: 7,
        },
        at: {
          ms: modified.getTime() + 500,
          clock: 'aws',
          precisionMs: 500,
          source: 's3 LastModified',
        },
        raw: expect.objectContaining({ ETag: '"e"' }),
      },
    })
  })

  it('fetches and decodes the content when asked', async () => {
    s3.on(GetObjectCommand).resolves({ LastModified: modified, Body: body(bytes('{"total":20}')) })
    const result = await s3Adapter.lookup(context(), bucket, { key: 'k', withBody: true })
    expect(result).toMatchObject({ found: true, observation: { body: { total: 20 } } })
    expect(s3.commandCalls(HeadObjectCommand)).toHaveLength(0)
  })

  it('says not yet for a missing object, or content it cannot decode', async () => {
    s3.on(HeadObjectCommand).rejects(sdkError('NotFound', 404))
    expect(await s3Adapter.lookup(context(), bucket, { key: 'k', withBody: false })).toEqual({
      found: false,
      state: 'no object at s3://receipts/k',
    })
    s3.on(GetObjectCommand).resolves({ Body: body(bytes('nope')) })
    expect(
      await s3Adapter.lookup(context(), bucket, { key: 'k', withBody: true, decode: 'json' }),
    ).toEqual({
      found: false,
      state: "s3://receipts/k exists, but its content isn't JSON",
    })
  })

  it("fails at once on 403, explaining why S3 can't say not-found", async () => {
    s3.on(HeadObjectCommand).rejects(sdkError('Forbidden', 403))
    const error = (await s3Adapter
      .lookup(context(), bucket, { key: 'k', withBody: false })
      .catch((e: unknown) => e)) as Error
    expect(error).toBeInstanceOf(DyeConfigError)
    expect(error.message).toContain('S3 answered 403 Forbidden for s3://receipts/k.')
    expect(error.message).toContain(
      'Give the role running the tests s3:GetObject and s3:ListBucket',
    )
  })

  it('needs a string key', async () => {
    await expect(
      s3Adapter.lookup(context(), bucket, { key: { id: 1 }, withBody: false }),
    ).rejects.toThrow('An S3 checkpoint needs a key')
  })
})

describe('dynamodb lookups', () => {
  const table = target('dynamodb', 'orders')

  it('gets the item with a consistent read', async () => {
    documents
      .on(GetCommand)
      .resolves({ Item: { orderId: 'x', status: 'STORED', storedAt: 1796083201 } })
    const result = await dynamodbAdapter.lookup(context(), table, {
      key: { orderId: 'x' },
      withBody: false,
      timestampFrom: 'storedAt',
    })
    expect(documents.commandCalls(GetCommand)[0]?.args[0].input).toEqual({
      TableName: 'orders',
      Key: { orderId: 'x' },
      ConsistentRead: true,
    })
    expect(result).toEqual({
      found: true,
      observation: {
        body: { orderId: 'x', status: 'STORED', storedAt: 1796083201 },
        attributes: {},
        meta: { table: 'orders', key: { orderId: 'x' } },
        at: { ms: 1796083201500, clock: 'aws', precisionMs: 500, source: 'item $.storedAt' },
        raw: { orderId: 'x', status: 'STORED', storedAt: 1796083201 },
      },
    })
  })

  it('says not yet when there is no item, and notes an unusable timestampFrom', async () => {
    documents.on(GetCommand).resolves({})
    expect(
      await dynamodbAdapter.lookup(context(), table, { key: { orderId: 'x' }, withBody: false }),
    ).toEqual({
      found: false,
      state: 'no item with key {"orderId":"x"} in orders',
    })
    documents.on(GetCommand).resolves({ Item: { orderId: 'x' } })
    const result = await dynamodbAdapter.lookup(context(), table, {
      key: { orderId: 'x' },
      withBody: false,
      timestampFrom: 'storedAt',
    })
    expect(result).toMatchObject({
      found: true,
      observation: { meta: { timestampFrom: 'missing, or not a time' } },
    })
  })

  it('fails at once on a key the table rejects, or a key that is not an object', async () => {
    documents.on(GetCommand).rejects(
      Object.assign(new Error('The provided key element does not match the schema'), {
        name: 'ValidationException',
      }),
    )
    await expect(
      dynamodbAdapter.lookup(context(), table, { key: { id: 'x' }, withBody: false }),
    ).rejects.toThrow(
      'dynamodb:GetItem on Table orders was rejected: The provided key element does not match the schema',
    )
    await expect(
      dynamodbAdapter.lookup(context(), table, { key: 'x', withBody: false }),
    ).rejects.toThrow('A DynamoDB checkpoint needs a key object')
  })
})
