import { DescribeTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DescribeStreamSummaryCommand, KinesisClient } from '@aws-sdk/client-kinesis'
import { HeadBucketCommand, S3Client } from '@aws-sdk/client-s3'
import { GetTopicAttributesCommand, SNSClient } from '@aws-sdk/client-sns'
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueUrlCommand,
  SQSClient,
} from '@aws-sdk/client-sqs'
import { mockClient } from 'aws-sdk-client-mock'
import { afterEach, describe, expect, it } from 'vitest'
import { checkResource, probeTapQueue } from '../../../src/aws/check'
import type { AdapterContext } from '../../../src/core/adapters'
import { assertArnAllowed } from '../../../src/core/arn'
import { DyeConfigError } from '../../../src/core/errors'
import { createLogger } from '../../../src/core/log'
import { forbiddenReason, recordAwsCommands } from '../../helpers/aws-recorder'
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
    // A fresh object per test, so each gets fresh (mocked) clients.
    awsConfig: {
      region: 'ap-southeast-2',
      credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
    },
    account: '111111111111',
    partition: 'aws',
    guard: { assertArn: (arn) => assertArnAllowed(arn, ['111111111111']) },
    log: createLogger('silent'),
    clock: new FakeClock(Date.parse('2026-12-02T00:00:00Z')),
  }
}

const mocks = {
  kinesis: mockClient(KinesisClient),
  sns: mockClient(SNSClient),
  sqs: mockClient(SQSClient),
  s3: mockClient(S3Client),
  dynamodb: mockClient(DynamoDBClient),
}

afterEach(() => {
  for (const mock of Object.values(mocks)) mock.reset()
})

const sdkError = (name: string, status: number, message = name) =>
  Object.assign(new Error(message), { name, $metadata: { httpStatusCode: status } })

describe('checkResource', () => {
  it('makes one read-only call per service, on the resolved target', async () => {
    mocks.kinesis.on(DescribeStreamSummaryCommand).resolves({})
    mocks.sns.on(GetTopicAttributesCommand).resolves({ Attributes: {} })
    mocks.sqs.on(GetQueueUrlCommand).resolves({ QueueUrl: 'https://sqs/111111111111/work' })
    mocks.s3.on(HeadBucketCommand).resolves({})
    mocks.dynamodb.on(DescribeTableCommand).resolves({ Table: {} })
    const recorder = recordAwsCommands()
    const ctx = context()

    expect(await checkResource(ctx, 'kinesis', 'orders-in')).toMatchObject({
      action: 'kinesis:DescribeStreamSummary',
      resolved: { name: 'orders-in' },
    })
    expect(mocks.kinesis.commandCalls(DescribeStreamSummaryCommand)[0]?.args[0].input).toEqual({
      StreamName: 'orders-in',
    })
    await checkResource(ctx, 'kinesis', 'arn:aws:kinesis:ap-southeast-2:111111111111:stream/x')
    expect(mocks.kinesis.commandCalls(DescribeStreamSummaryCommand)[1]?.args[0].input).toEqual({
      StreamARN: 'arn:aws:kinesis:ap-southeast-2:111111111111:stream/x',
    })

    expect((await checkResource(ctx, 'sns', 'events')).action).toBe('sns:GetTopicAttributes')
    expect(mocks.sns.commandCalls(GetTopicAttributesCommand)[0]?.args[0].input).toEqual({
      TopicArn: 'arn:aws:sns:ap-southeast-2:111111111111:events',
    })

    // Resolving a queue is GetQueueUrl, which is the check: nothing else is sent.
    expect((await checkResource(ctx, 'sqs', 'work')).action).toBe('sqs:GetQueueUrl')
    expect(mocks.sqs.calls()).toHaveLength(1)

    expect((await checkResource(ctx, 's3', 'uploads')).action).toBe('s3:HeadBucket')
    expect(mocks.s3.commandCalls(HeadBucketCommand)[0]?.args[0].input).toEqual({
      Bucket: 'uploads',
      ExpectedBucketOwner: '111111111111',
    })

    expect((await checkResource(ctx, 'dynamodb', 'orders')).action).toBe('dynamodb:DescribeTable')

    recorder.stop()
    expect(recorder.violations()).toEqual([])
  })

  it('says a resource is missing', async () => {
    mocks.sns
      .on(GetTopicAttributesCommand)
      .rejects(sdkError('NotFoundException', 404, 'Topic does not exist'))
    mocks.s3.on(HeadBucketCommand).rejects(sdkError('NotFound', 404))
    mocks.sqs
      .on(GetQueueUrlCommand)
      .rejects(sdkError('QueueDoesNotExist', 400, 'The specified queue does not exist.'))
    const ctx = context()

    const sns = (await checkResource(ctx, 'sns', 'events').catch((e: unknown) => e)) as Error
    expect(sns).toBeInstanceOf(DyeConfigError)
    expect(sns.message).toBe(
      "Topic events (account 111111111111, ap-southeast-2) doesn't exist (sns:GetTopicAttributes: Topic does not exist).",
    )
    await expect(checkResource(ctx, 's3', 'uploads')).rejects.toThrow(
      "Bucket uploads (account 111111111111, ap-southeast-2) doesn't exist (s3:HeadBucket",
    )
    await expect(checkResource(ctx, 'sqs', 'work')).rejects.toThrow(
      "Queue work (account 111111111111, ap-southeast-2) doesn't exist",
    )
  })

  it('says a call was denied, and what permission it needs', async () => {
    mocks.dynamodb
      .on(DescribeTableCommand)
      .rejects(
        sdkError('AccessDeniedException', 400, 'not authorized to perform dynamodb:DescribeTable'),
      )
    mocks.s3.on(HeadBucketCommand).rejects(sdkError('Forbidden', 403))
    const ctx = context()

    const error = (await checkResource(ctx, 'dynamodb', 'orders').catch(
      (e: unknown) => e,
    )) as DyeConfigError
    expect(error.message.split('\n')[0]).toBe(
      'dynamodb:DescribeTable was denied on Table orders (account 111111111111, ap-southeast-2): not authorized to perform dynamodb:DescribeTable',
    )
    expect(error.hint).toContain('needs this permission')
    await expect(checkResource(ctx, 's3', 'uploads')).rejects.toThrow(
      's3:HeadBucket was denied on Bucket uploads',
    )
  })

  it('refuses an ARN in an account the environment may not use', async () => {
    await expect(
      checkResource(context(), 'sns', 'arn:aws:sns:ap-southeast-2:999999999999:events'),
    ).rejects.toThrow('999999999999')
    expect(mocks.sns.calls()).toHaveLength(0)
  })
})

describe('probeTapQueue', () => {
  it('creates a tagged dyetest- queue and deletes it', async () => {
    mocks.sqs
      .on(CreateQueueCommand)
      .resolves({ QueueUrl: 'https://sqs/111111111111/dyetest-probe-me-abc' })
    mocks.sqs.on(DeleteQueueCommand).resolves({})
    const recorder = recordAwsCommands()

    const name = await probeTapQueue(context(), { owner: 'me', hostTag: 'h0st01' })
    expect(name).toMatch(/^dyetest-probe-me-[0-9a-f]{6}$/)
    const created = mocks.sqs.commandCalls(CreateQueueCommand)[0]?.args[0].input
    expect(created).toMatchObject({
      QueueName: name,
      tags: {
        'dye-test:managed': 'true',
        'dye-test:owner': 'me',
        'dye-test:host': 'h0st01',
        'dye-test:created': '2026-12-02T00:00:00.000Z',
        'dye-test:heartbeat': '2026-12-02T00:00:00.000Z',
      },
    })
    expect(mocks.sqs.commandCalls(DeleteQueueCommand)[0]?.args[0].input).toEqual({
      QueueUrl: 'https://sqs/111111111111/dyetest-probe-me-abc',
    })
    recorder.stop()
    expect(recorder.violations()).toEqual([])
    expect(
      forbiddenReason({ service: 'sqs', command: 'CreateQueue', input: { QueueName: name } }),
    ).toBeUndefined()
  })

  it('says which call was denied', async () => {
    mocks.sqs.on(CreateQueueCommand).rejects(sdkError('AccessDenied', 403))
    await expect(probeTapQueue(context(), { owner: 'me', hostTag: 'h' })).rejects.toThrow(
      /^sqs:CreateQueue was denied on Queue dyetest-probe-me-/,
    )
  })
})
