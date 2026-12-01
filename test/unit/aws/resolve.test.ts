import { GetQueueUrlCommand, SQSClient } from '@aws-sdk/client-sqs'
import { mockClient } from 'aws-sdk-client-mock'
import { afterEach, describe, expect, it } from 'vitest'
import { dynamodbAdapter } from '../../../src/aws/dynamodb'
import { kinesisAdapter } from '../../../src/aws/kinesis'
import { s3Adapter } from '../../../src/aws/s3'
import { snsAdapter } from '../../../src/aws/sns'
import { sqsAdapter } from '../../../src/aws/sqs'
import type { AdapterContext } from '../../../src/core/adapters'
import { assertArnAllowed, partitionOf } from '../../../src/core/arn'
import { DyeConfigError, DyeGuardError } from '../../../src/core/errors'
import { createLogger } from '../../../src/core/log'
import { systemClock } from '../../../src/core/time/clock'

function context(overrides: { partition?: string; allowed?: string[] } = {}): AdapterContext {
  const allowed = overrides.allowed ?? ['111111111111', '333333333333']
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
    partition: overrides.partition ?? 'aws',
    guard: { assertArn: (arn) => assertArnAllowed(arn, allowed) },
    log: createLogger('silent'),
    clock: systemClock,
  }
}

const sqsMock = mockClient(SQSClient)
afterEach(() => {
  sqsMock.reset()
})

describe('kinesis', () => {
  it('resolves a name in the session account and region', async () => {
    expect(await kinesisAdapter.resolve(context(), 'orders-in-dev')).toEqual({
      service: 'kinesis',
      name: 'orders-in-dev',
      target: 'orders-in-dev',
      arn: 'arn:aws:kinesis:ap-southeast-2:111111111111:stream/orders-in-dev',
      account: '111111111111',
      region: 'ap-southeast-2',
      fifo: false,
    })
  })

  it('passes ARNs in allowed accounts through, and refuses the rest', async () => {
    const arn = 'arn:aws:kinesis:ap-southeast-2:333333333333:stream/shared'
    expect(await kinesisAdapter.resolve(context(), arn)).toMatchObject({
      name: 'shared',
      target: arn,
      account: '333333333333',
    })
    await expect(
      kinesisAdapter.resolve(context(), 'arn:aws:kinesis:ap-southeast-2:999999999999:stream/x'),
    ).rejects.toThrow(DyeGuardError)
  })

  it('refuses ARNs in another region, or for another service', async () => {
    await expect(
      kinesisAdapter.resolve(context(), 'arn:aws:kinesis:us-east-1:111111111111:stream/x'),
    ).rejects.toThrow(
      'is in region us-east-1, but environment "dev" uses ap-southeast-2. dye-test uses one region per environment.',
    )
    await expect(
      kinesisAdapter.resolve(context(), 'arn:aws:sns:ap-southeast-2:111111111111:x'),
    ).rejects.toThrow(DyeConfigError)
  })
})

describe('sns', () => {
  it('builds the topic ARN in the session partition, and spots FIFO topics', async () => {
    expect(await snsAdapter.resolve(context({ partition: 'aws-cn' }), 'events.fifo')).toMatchObject(
      {
        name: 'events.fifo',
        target: 'arn:aws-cn:sns:ap-southeast-2:111111111111:events.fifo',
        fifo: true,
      },
    )
  })

  it('takes topic ARNs as they are', async () => {
    const arn = 'arn:aws:sns:ap-southeast-2:111111111111:inventory-events'
    expect(await snsAdapter.resolve(context(), arn)).toMatchObject({
      name: 'inventory-events',
      target: arn,
      fifo: false,
    })
  })
})

describe('sqs', () => {
  const url = 'https://sqs.ap-southeast-2.amazonaws.com/111111111111/orders'

  it('looks up the queue URL by name', async () => {
    sqsMock.on(GetQueueUrlCommand, { QueueName: 'orders' }).resolves({ QueueUrl: url })
    expect(await sqsAdapter.resolve(context(), 'orders')).toEqual({
      service: 'sqs',
      name: 'orders',
      target: url,
      arn: 'arn:aws:sqs:ap-southeast-2:111111111111:orders',
      account: '111111111111',
      region: 'ap-southeast-2',
      fifo: false,
    })
  })

  it('passes the owner account for ARNs', async () => {
    const other = 'https://sqs.ap-southeast-2.amazonaws.com/333333333333/shared.fifo'
    sqsMock
      .on(GetQueueUrlCommand, { QueueName: 'shared.fifo', QueueOwnerAWSAccountId: '333333333333' })
      .resolves({ QueueUrl: other })
    const arn = 'arn:aws:sqs:ap-southeast-2:333333333333:shared.fifo'
    expect(await sqsAdapter.resolve(context(), arn)).toMatchObject({
      target: other,
      account: '333333333333',
      fifo: true,
    })
  })

  it('names the queue, account and region when it does not exist', async () => {
    sqsMock.on(GetQueueUrlCommand).rejects(
      Object.assign(new Error('The specified queue does not exist.'), {
        name: 'QueueDoesNotExist',
      }),
    )
    const error = (await sqsAdapter.resolve(context(), 'nope').catch((e: unknown) => e)) as Error
    expect(error).toBeInstanceOf(DyeConfigError)
    expect(error.message).toBe(
      "Queue nope (account 111111111111, ap-southeast-2) doesn't exist (sqs:GetQueueUrl: The specified queue does not exist.).",
    )
  })

  it('explains denied lookups', async () => {
    sqsMock.on(GetQueueUrlCommand).rejects(
      Object.assign(new Error('not authorized'), {
        name: 'AccessDenied',
        $metadata: { httpStatusCode: 403 },
      }),
    )
    await expect(sqsAdapter.resolve(context(), 'orders')).rejects.toThrow(
      'sqs:GetQueueUrl was denied on Queue orders (account 111111111111, ap-southeast-2): not authorized\nThe role running the tests needs this permission (spec §16.1).',
    )
  })
})

describe('s3', () => {
  it('takes bucket names, and reduces bucket ARNs to the name', async () => {
    expect(await s3Adapter.resolve(context(), 'uploads')).toMatchObject({
      name: 'uploads',
      target: 'uploads',
      arn: 'arn:aws:s3:::uploads',
      account: '111111111111',
    })
    expect(await s3Adapter.resolve(context(), 'arn:aws:s3:::uploads')).toMatchObject({
      target: 'uploads',
    })
    await expect(s3Adapter.resolve(context(), 'arn:aws:s3:::uploads/key')).rejects.toThrow(
      "isn't a bucket ARN",
    )
  })
})

describe('dynamodb', () => {
  it('takes table names and ARNs', async () => {
    expect(await dynamodbAdapter.resolve(context(), 'orders-dev')).toMatchObject({
      name: 'orders-dev',
      target: 'orders-dev',
      arn: 'arn:aws:dynamodb:ap-southeast-2:111111111111:table/orders-dev',
    })
    const arn = 'arn:aws:dynamodb:ap-southeast-2:333333333333:table/shared'
    expect(await dynamodbAdapter.resolve(context(), arn)).toMatchObject({
      name: 'shared',
      target: arn,
      account: '333333333333',
    })
  })
})

describe('partitionOf', () => {
  it('reads the partition from the caller identity', () => {
    expect(partitionOf('arn:aws-cn:sts::111111111111:assumed-role/Dev/me')).toBe('aws-cn')
    expect(partitionOf('arn:aws:iam::000000000000:root')).toBe('aws')
    expect(partitionOf('nonsense')).toBe('aws')
  })
})
