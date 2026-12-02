import { DeleteItemCommand, DescribeTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge'
import {
  GetRecordsCommand,
  GetShardIteratorCommand,
  KinesisClient,
  PutRecordCommand,
} from '@aws-sdk/client-kinesis'
import { DeleteObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns'
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs'
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'
import { afterEach, describe, expect, it } from 'vitest'
import { dynamodbAdapter } from '../../../src/aws/dynamodb'
import { checkPutOptions, encodePayload, messageAttributes } from '../../../src/aws/encode'
import { eventbridgeAdapter } from '../../../src/aws/eventbridge'
import { kinesisAdapter } from '../../../src/aws/kinesis'
import { awsReplayer } from '../../../src/aws/replay'
import { s3Adapter } from '../../../src/aws/s3'
import { snsAdapter } from '../../../src/aws/sns'
import { sqsAdapter } from '../../../src/aws/sqs'
import type { AdapterContext, PutInput, PutOptions, Resolved } from '../../../src/core/adapters'
import { DyeConfigError, DyeGuardError } from '../../../src/core/errors'
import { createLogger } from '../../../src/core/log'
import { FakeClock } from '../../helpers/fake-clock'

const DYE = 'dye-01jy3k8q9x4m2b7c5d6e8f9g0h'
const RUN = 'tester-01jy3k8q9x4m2b7c5d6e8f9g0h'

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

const target = (service: string, value: string, fifo = false): Resolved => ({
  service,
  name: value.split(/[/:]/).at(-1) ?? value,
  target: value,
  account: '111111111111',
  region: 'ap-southeast-2',
  fifo,
})

const input = (
  payload: unknown,
  options: PutOptions = {},
  marker: string | false = RUN,
): PutInput => ({
  payload,
  options,
  marker,
  dye: DYE,
})

const text = (bytes: unknown) => new TextDecoder().decode(bytes as Uint8Array)

const kinesis = mockClient(KinesisClient)
const sqs = mockClient(SQSClient)
const sns = mockClient(SNSClient)
const s3 = mockClient(S3Client)
const documents = mockClient(DynamoDBDocumentClient)
const tables = mockClient(DynamoDBClient)
const events = mockClient(EventBridgeClient)
afterEach(() => {
  for (const mock of [kinesis, sqs, sns, s3, documents, tables, events]) mock.reset()
})

describe('encoding', () => {
  it('sends objects as JSON, strings as UTF-8 and bytes as they are', () => {
    expect(encodePayload({ a: 1 }, 'S3')).toMatchObject({
      text: '{"a":1}',
      contentType: 'application/json',
    })
    expect(encodePayload('hi', 'S3')).toMatchObject({
      text: 'hi',
      contentType: 'text/plain; charset=utf-8',
    })
    const bytes = new Uint8Array([1, 2])
    expect(encodePayload(bytes, 'S3')).toEqual({ bytes, contentType: 'application/octet-stream' })
    expect(() => encodePayload(undefined, 'S3')).toThrow('A S3 put needs a payload.')
    expect(() => encodePayload({ n: 1n }, 'S3')).toThrow("The S3 payload can't be sent as JSON")
  })

  it('adds the marker attribute unless the message is already full, or it is off', () => {
    const ctx = context()
    expect(messageAttributes({ kind: 'order' }, RUN, ctx)).toEqual({
      kind: { DataType: 'String', StringValue: 'order' },
      'dye-test-run': { DataType: 'String', StringValue: RUN },
    })
    const ten = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`a${i}`, 'x']))
    expect(Object.keys(messageAttributes(ten, RUN, ctx) ?? {})).toHaveLength(10)
    expect(messageAttributes(undefined, false, ctx)).toBeUndefined()
    expect(() => messageAttributes({ n: 1 as never }, RUN, ctx)).toThrow(
      'Message attribute "n" must be a string.',
    )
  })

  it('refuses options a source does not take', () => {
    expect(() => checkPutOptions('SNS', { delay: '5s', id: 'x' }, ['subject'])).toThrow(
      "SNS puts don't take delay: they take subject.",
    )
    expect(() => checkPutOptions('DynamoDB', { key: 'k' }, [])).toThrow(
      "DynamoDB puts don't take key: they take no options.",
    )
    expect(() =>
      checkPutOptions('S3', { key: 'k', cleanup: false, marker: true }, ['key']),
    ).not.toThrow()
  })
})

describe('kinesis', () => {
  const stream = target('kinesis', 'orders-in-dev')
  const arrived = new Date('2026-12-01T00:00:01.234Z')

  function readbackWorks() {
    kinesis.on(PutRecordCommand).resolves({ ShardId: 'shardId-000000000000', SequenceNumber: '42' })
    kinesis.on(GetShardIteratorCommand).resolves({ ShardIterator: 'it' })
    kinesis.on(GetRecordsCommand).resolves({
      Records: [
        {
          SequenceNumber: '42',
          ApproximateArrivalTimestamp: arrived,
          Data: new Uint8Array(),
          PartitionKey: DYE,
        },
      ],
    })
  }

  it('puts the record with the dye as the default partition key', async () => {
    readbackWorks()
    const outcome = await kinesisAdapter.put(context(), stream, input({ orderId: DYE }))
    const put = kinesis.commandCalls(PutRecordCommand)[0]?.args[0].input
    expect(put).toMatchObject({ StreamName: 'orders-in-dev', PartitionKey: DYE })
    expect(text(put?.Data)).toBe(`{"orderId":"${DYE}"}`)
    expect(outcome.meta).toEqual({
      shardId: 'shardId-000000000000',
      sequenceNumber: '42',
      partitionKey: DYE,
    })
  })

  it("reads the record back for Kinesis's own arrival time", async () => {
    readbackWorks()
    const outcome = await kinesisAdapter.put(context(), stream, input('x'))
    expect(kinesis.commandCalls(GetShardIteratorCommand)[0]?.args[0].input).toEqual({
      StreamName: 'orders-in-dev',
      ShardId: 'shardId-000000000000',
      ShardIteratorType: 'AT_SEQUENCE_NUMBER',
      StartingSequenceNumber: '42',
    })
    expect(kinesis.commandCalls(GetRecordsCommand)[0]?.args[0].input).toEqual({
      ShardIterator: 'it',
      Limit: 1,
    })
    expect(outcome.at).toEqual({
      ms: arrived.getTime(),
      clock: 'aws',
      precisionMs: 1,
      source: 'kinesis ApproximateArrivalTimestamp',
    })
  })

  it('uses StreamARN for ARNs, and passes the explicit hash key', async () => {
    readbackWorks()
    const arn = 'arn:aws:kinesis:ap-southeast-2:333333333333:stream/shared'
    await kinesisAdapter.put(
      context(),
      target('kinesis', arn),
      input('x', { partitionKey: 'p', explicitHashKey: '7' }),
    )
    expect(kinesis.commandCalls(PutRecordCommand)[0]?.args[0].input).toMatchObject({
      StreamARN: arn,
      PartitionKey: 'p',
      ExplicitHashKey: '7',
    })
    expect(kinesis.commandCalls(GetRecordsCommand)[0]?.args[0].input).toMatchObject({
      StreamARN: arn,
    })
  })

  it('falls back to the local time when readback fails, and says why', async () => {
    kinesis.on(PutRecordCommand).resolves({ ShardId: 's', SequenceNumber: '1' })
    kinesis.on(GetShardIteratorCommand).rejects(
      Object.assign(new Error('Rate exceeded'), {
        name: 'ProvisionedThroughputExceededException',
      }),
    )
    const outcome = await kinesisAdapter.put(context(), stream, input('x'))
    expect(outcome.at).toMatchObject({ clock: 'local', source: 'request midpoint' })
    expect(outcome.meta.readback).toBe('readback failed: ProvisionedThroughputExceededException')
  })

  it('skips readback when asked', async () => {
    kinesis.on(PutRecordCommand).resolves({ ShardId: 's', SequenceNumber: '1' })
    const outcome = await kinesisAdapter.put(context(), stream, input('x', { readback: false }))
    expect(kinesis.commandCalls(GetShardIteratorCommand)).toHaveLength(0)
    expect(outcome.at?.clock).toBe('local')
  })

  it('names the stream when it does not exist', async () => {
    kinesis
      .on(PutRecordCommand)
      .rejects(
        Object.assign(new Error('Stream x not found'), { name: 'ResourceNotFoundException' }),
      )
    const error = (await kinesisAdapter
      .put(context(), stream, input('x'))
      .catch((e: unknown) => e)) as Error
    expect(error).toBeInstanceOf(DyeConfigError)
    expect(error.message).toBe(
      "Stream orders-in-dev doesn't exist (kinesis:PutRecord: Stream x not found).",
    )
  })
})

describe('sqs', () => {
  const queue = target('sqs', 'https://sqs.ap-southeast-2.amazonaws.com/111111111111/orders')
  const fifo = target(
    'sqs',
    'https://sqs.ap-southeast-2.amazonaws.com/111111111111/orders.fifo',
    true,
  )

  it('sends the body with the marker and attributes', async () => {
    sqs.on(SendMessageCommand).resolves({ MessageId: 'm1' })
    const outcome = await sqsAdapter.put(
      context(),
      queue,
      input({ orderId: DYE }, { attributes: { kind: 'order' }, delay: '5s' }),
    )
    expect(sqs.commandCalls(SendMessageCommand)[0]?.args[0].input).toEqual({
      QueueUrl: queue.target,
      MessageBody: `{"orderId":"${DYE}"}`,
      MessageAttributes: {
        kind: { DataType: 'String', StringValue: 'order' },
        'dye-test-run': { DataType: 'String', StringValue: RUN },
      },
      DelaySeconds: 5,
    })
    expect(outcome.meta).toEqual({ messageId: 'm1' })
  })

  it('groups FIFO messages by the dye, with a random deduplication id', async () => {
    sqs.on(SendMessageCommand).resolves({ MessageId: 'm1', SequenceNumber: '9' })
    const outcome = await sqsAdapter.put(context(), fifo, input('x', {}, false))
    const sent = sqs.commandCalls(SendMessageCommand)[0]?.args[0].input
    expect(sent?.MessageGroupId).toBe(DYE)
    expect(sent?.MessageDeduplicationId).toMatch(/^[0-9a-f-]{36}$/)
    expect(sent?.MessageAttributes).toBeUndefined()
    expect(outcome.meta).toEqual({ messageId: 'm1', sequenceNumber: '9' })
  })

  it('refuses delays SQS would reject, and bytes', async () => {
    await expect(sqsAdapter.put(context(), fifo, input('x', { delay: '5s' }))).rejects.toThrow(
      "SQS doesn't allow a per-message delay on FIFO queues",
    )
    await expect(sqsAdapter.put(context(), queue, input('x', { delay: '1.5s' }))).rejects.toThrow(
      'delay must be whole seconds, up to 15m (got 1.5s).',
    )
    await expect(sqsAdapter.put(context(), queue, input(new Uint8Array([1])))).rejects.toThrow(
      'SQS message bodies are text',
    )
    expect(sqs.commandCalls(SendMessageCommand)).toHaveLength(0)
  })
})

describe('sns', () => {
  const topic = target('sns', 'arn:aws:sns:ap-southeast-2:111111111111:order-events')

  it('publishes with the subject, attributes and marker', async () => {
    sns.on(PublishCommand).resolves({ MessageId: 'm1' })
    await snsAdapter.put(context(), topic, input('hello', { subject: 'Order' }))
    expect(sns.commandCalls(PublishCommand)[0]?.args[0].input).toEqual({
      TopicArn: topic.target,
      Message: 'hello',
      Subject: 'Order',
      MessageAttributes: { 'dye-test-run': { DataType: 'String', StringValue: RUN } },
    })
  })

  it('sets the group and deduplication ids on FIFO topics', async () => {
    sns.on(PublishCommand).resolves({ MessageId: 'm1', SequenceNumber: '3' })
    const fifoTopic = target('sns', `${topic.target}.fifo`, true)
    await snsAdapter.put(context(), fifoTopic, input('x', { groupId: 'g', dedupId: 'd' }))
    expect(sns.commandCalls(PublishCommand)[0]?.args[0].input).toMatchObject({
      MessageGroupId: 'g',
      MessageDeduplicationId: 'd',
    })
  })
})

describe('s3', () => {
  const bucket = target('s3', 'uploads')

  it('puts the object with its content type and the marker metadata', async () => {
    s3.on(PutObjectCommand).resolves({ ETag: '"abc"', VersionId: 'v1' })
    const outcome = await s3Adapter.put(
      context(),
      bucket,
      input({ a: 1 }, { key: `incoming/${DYE}.json`, metadata: { source: 'test' } }),
    )
    const sent = s3.commandCalls(PutObjectCommand)[0]?.args[0].input
    expect(sent).toMatchObject({
      Bucket: 'uploads',
      Key: `incoming/${DYE}.json`,
      ContentType: 'application/json',
      Metadata: { source: 'test', 'dye-test-run': RUN },
    })
    expect(text(sent?.Body)).toBe('{"a":1}')
    expect(outcome.meta).toEqual({
      bucket: 'uploads',
      key: `incoming/${DYE}.json`,
      etag: '"abc"',
      versionId: 'v1',
    })
  })

  it('never overwrites, and records the exact version for cleanup', async () => {
    s3.on(PutObjectCommand).resolves({ VersionId: 'v1' })
    const outcome = await s3Adapter.put(context(), bucket, input('x', { key: 'k' }))
    expect(s3.commandCalls(PutObjectCommand)[0]?.args[0].input.IfNoneMatch).toBe('*')
    expect(outcome.cleanup).toEqual({
      service: 's3',
      command: 'DeleteObject',
      input: { Bucket: 'uploads', Key: 'k', VersionId: 'v1' },
    })

    s3.reset()
    s3.on(PutObjectCommand).resolves({})
    const unversioned = await s3Adapter.put(context(), bucket, input('x', { key: 'k' }))
    expect(unversioned.cleanup?.input).toEqual({ Bucket: 'uploads', Key: 'k' })
  })

  it('refuses to replace an existing object', async () => {
    s3.on(PutObjectCommand).rejects(
      Object.assign(new Error('At least one of the pre-conditions you specified did not hold'), {
        name: 'PreconditionFailed',
        $metadata: { httpStatusCode: 412 },
      }),
    )
    const error = (await s3Adapter
      .put(context(), bucket, input('x', { key: 'k' }))
      .catch((e: unknown) => e)) as Error
    expect(error).toBeInstanceOf(DyeGuardError)
    expect(error.message).toBe(
      "s3://uploads/k already exists, and dye-test doesn't overwrite data it didn't write.\nPut a dye in the key, e.g. incoming/<dye>.json.",
    )
  })

  it('deletes exactly the version it wrote', async () => {
    s3.on(DeleteObjectCommand).resolves({})
    await s3Adapter.cleanup?.(context(), {
      service: 's3',
      command: 'DeleteObject',
      input: { Bucket: 'uploads', Key: 'k', VersionId: 'v1' },
    })
    expect(s3.commandCalls(DeleteObjectCommand)[0]?.args[0].input).toEqual({
      Bucket: 'uploads',
      Key: 'k',
      VersionId: 'v1',
    })
  })

  it('needs a key', async () => {
    await expect(s3Adapter.put(context(), bucket, input('x'))).rejects.toThrow('S3 puts need a key')
  })
})

describe('dynamodb', () => {
  const table = target('dynamodb', 'orders-dev')

  function schema(...keys: [string, 'HASH' | 'RANGE'][]) {
    tables.on(DescribeTableCommand).resolves({
      Table: { KeySchema: keys.map(([AttributeName, KeyType]) => ({ AttributeName, KeyType })) },
    })
  }

  it('puts the item only if its key is new', async () => {
    schema(['orderId', 'HASH'])
    documents.on(PutCommand).resolves({})
    const outcome = await dynamodbAdapter.put(context(), table, input({ orderId: DYE, qty: 2 }))
    expect(documents.commandCalls(PutCommand)[0]?.args[0].input).toEqual({
      TableName: 'orders-dev',
      Item: { orderId: DYE, qty: 2 },
      ConditionExpression: 'attribute_not_exists(#pk)',
      ExpressionAttributeNames: { '#pk': 'orderId' },
    })
    expect(outcome.meta).toEqual({ table: 'orders-dev', key: { orderId: DYE } })
    expect(outcome.cleanup).toEqual({
      service: 'dynamodb',
      command: 'DeleteItem',
      input: { TableName: 'orders-dev', Key: { orderId: { S: DYE } } },
    })
  })

  it('describes each table once per session', async () => {
    schema(['orderId', 'HASH'])
    documents.on(PutCommand).resolves({})
    const ctx = context()
    await dynamodbAdapter.put(ctx, table, input({ orderId: 'a' }))
    await dynamodbAdapter.put(ctx, table, input({ orderId: 'b' }))
    expect(tables.commandCalls(DescribeTableCommand)).toHaveLength(1)
  })

  it('keeps composite, numeric and binary keys in a form that survives JSON', async () => {
    schema(['pk', 'HASH'], ['sk', 'RANGE'])
    documents.on(PutCommand).resolves({})
    tables.on(DeleteItemCommand).resolves({})
    const ctx = context()
    const outcome = await dynamodbAdapter.put(
      ctx,
      table,
      input({ pk: new Uint8Array([1, 2, 3]), sk: 7, other: 'x' }),
    )
    const descriptor = JSON.parse(JSON.stringify(outcome.cleanup))
    expect(descriptor.input.Key).toEqual({ pk: { B: 'AQID' }, sk: { N: '7' } })
    expect(outcome.meta.key).toEqual({ pk: 'base64:AQID', sk: 7 })

    await dynamodbAdapter.cleanup?.(ctx, descriptor)
    expect(tables.commandCalls(DeleteItemCommand)[0]?.args[0].input).toEqual({
      TableName: 'orders-dev',
      Key: { pk: { B: Buffer.from([1, 2, 3]) }, sk: { N: '7' } },
    })
  })

  it("refuses to replace an existing item, or an item missing the table's key", async () => {
    schema(['orderId', 'HASH'])
    documents.on(PutCommand).rejects(
      Object.assign(new Error('The conditional request failed'), {
        name: 'ConditionalCheckFailedException',
      }),
    )
    const error = (await dynamodbAdapter
      .put(context(), table, input({ orderId: 'existing' }))
      .catch((e: unknown) => e)) as Error
    expect(error).toBeInstanceOf(DyeGuardError)
    expect(error.message).toContain(
      'Table orders-dev already has an item with key {"orderId":"existing"}, and dye-test doesn\'t overwrite data it didn\'t write.',
    )
    await expect(dynamodbAdapter.put(context(), table, input({ id: 'x' }))).rejects.toThrow(
      "The item has no usable orderId, which is part of table orders-dev's key (orderId).",
    )
  })

  it('takes items only', async () => {
    await expect(dynamodbAdapter.put(context(), table, input('x'))).rejects.toThrow(
      'DynamoDB puts take an item: an object of attributes.',
    )
  })
})

describe('awsReplayer', () => {
  it('runs a ledger descriptor through the adapter that wrote it', async () => {
    s3.on(DeleteObjectCommand).resolves({})
    const replay = awsReplayer(context())
    await replay({ service: 's3', command: 'DeleteObject', input: { Bucket: 'b', Key: 'k' } })
    expect(s3.commandCalls(DeleteObjectCommand)).toHaveLength(1)
    await expect(replay({ service: 'sqs', command: 'PurgeQueue', input: {} })).rejects.toThrow(
      "dye-test can't replay sqs PurgeQueue: no adapter cleans up sqs.",
    )
    await expect(
      replay({ service: 's3', command: 'DeleteBucket', input: { Bucket: 'b' } }),
    ).rejects.toThrow("The S3 adapter can't run DeleteBucket.")
  })
})

describe('eventbridge', () => {
  const bus = target('eventbridge', 'orders-bus')
  const event = { source: 'orders.service', detailType: 'OrderPlaced' }

  it('resolves bus names and ARNs', async () => {
    const ctx = context()
    expect(await eventbridgeAdapter.resolve(ctx, 'orders-bus')).toMatchObject({
      name: 'orders-bus',
      target: 'orders-bus',
      arn: 'arn:aws:events:ap-southeast-2:111111111111:event-bus/orders-bus',
    })
    const arn = 'arn:aws:events:ap-southeast-2:222222222222:event-bus/shared'
    expect(await eventbridgeAdapter.resolve(ctx, arn)).toMatchObject({
      name: 'shared',
      target: arn,
      account: '222222222222',
    })
    const refused = {
      ...ctx,
      guard: {
        assertArn: () => {
          throw new DyeGuardError('not allowed')
        },
      },
    }
    await expect(eventbridgeAdapter.resolve(refused, arn)).rejects.toThrow('not allowed')
  })

  it('sends one event, with the payload as its detail, and no marker', async () => {
    events.on(PutEventsCommand).resolves({ FailedEntryCount: 0, Entries: [{ EventId: 'ev-1' }] })
    const arn = 'arn:aws:dynamodb:ap-southeast-2:111111111111:table/orders'
    const out = await eventbridgeAdapter.put(
      context(),
      bus,
      input({ orderId: DYE, qty: 2 }, { ...event, resources: [arn] }),
    )
    expect(events.commandCalls(PutEventsCommand)[0]?.args[0].input).toEqual({
      Entries: [
        {
          EventBusName: 'orders-bus',
          Source: 'orders.service',
          DetailType: 'OrderPlaced',
          Detail: JSON.stringify({ orderId: DYE, qty: 2 }),
          Resources: [arn],
        },
      ],
    })
    expect(out).toEqual({ meta: { eventId: 'ev-1' } })
  })

  it('fails when the entry failed, though PutEvents answered 200', async () => {
    events.on(PutEventsCommand).resolves({
      FailedEntryCount: 1,
      Entries: [{ ErrorCode: 'MalformedDetail', ErrorMessage: 'Detail is malformed.' }],
    })
    await expect(eventbridgeAdapter.put(context(), bus, input({ a: 1 }, event))).rejects.toThrow(
      'MalformedDetail: Detail is malformed.',
    )
  })

  it('needs source, detailType and an object, and refuses options it does not take', async () => {
    const put = (payload: unknown, options: PutOptions) =>
      eventbridgeAdapter.put(context(), bus, input(payload, options))
    await expect(put({ a: 1 }, { source: 'x' })).rejects.toThrow('need source and detailType')
    await expect(put('text', event)).rejects.toThrow("it becomes the event's detail")
    await expect(put([1], event)).rejects.toThrow(DyeConfigError)
    await expect(put({ a: 1 }, { ...event, subject: 'x' })).rejects.toThrow(
      "EventBridge puts don't take subject: they take source, detailType, resources.",
    )
    expect(events.commandCalls(PutEventsCommand)).toHaveLength(0)
  })
})
