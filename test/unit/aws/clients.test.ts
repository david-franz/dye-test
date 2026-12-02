import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { SNSClient, SubscribeCommand } from '@aws-sdk/client-sns'
import {
  CreateQueueCommand,
  PurgeQueueCommand,
  SendMessageCommand,
  SetQueueAttributesCommand,
  SQSClient,
} from '@aws-sdk/client-sqs'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ALLOWLISTS,
  allowlistFor,
  CREATING,
  checkCommand,
  ownQueue,
  ownSubscriptions,
} from '../../../src/aws/allowlist'
import {
  CONNECT_TIMEOUT_MS,
  clientConfig,
  clientFor,
  describeTarget,
  guardClient,
  setClientPolicy,
} from '../../../src/aws/clients'
import { DyeGuardError } from '../../../src/core/errors'
import { createLogger } from '../../../src/core/log'
import { forbiddenReason, recordAwsCommands } from '../../helpers/aws-recorder'

interface SentRequest {
  method: string
  path: string
  headers: Record<string, string>
}

/** SDK config whose requests never leave the process: each is recorded, then rejected. */
function offline() {
  const sent: SentRequest[] = []
  const config = {
    region: 'us-east-1',
    credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
    maxAttempts: 1,
    requestHandler: {
      handle: async (request: SentRequest) => {
        sent.push(request)
        throw Object.assign(new Error('offline'), { name: 'Offline' })
      },
    },
  }
  return { sent, config }
}

const QUEUE = 'https://sqs.us-east-1.amazonaws.com/111111111111/orders'
const log = createLogger('silent')

describe('checkCommand', () => {
  it('allows the commands on the service list', () => {
    expect(() => checkCommand('sqs', 'SendMessage', {})).not.toThrow()
    expect(() => checkCommand('sts', 'GetCallerIdentity', {})).not.toThrow()
  })

  it('blocks anything else, naming the command and what the client may send', () => {
    expect(() => checkCommand('sqs', 'PurgeQueue', {})).toThrow(DyeGuardError)
    expect(() => checkCommand('sqs', 'PurgeQueue', {})).toThrow(
      'dye-test blocked sqs:PurgeQueue: its sqs client only sends GetQueueUrl, SendMessage, CreateQueue, ListQueues, GetQueueAttributes, ReceiveMessage, DeleteMessage, DeleteMessageBatch, ListQueueTags, TagQueue, DeleteQueue (hard rules, spec §1.4).',
    )
    expect(() => checkCommand('sts', 'AssumeRole', {})).toThrow(DyeGuardError)
    expect(() => checkCommand('s3', 'toString', {})).toThrow(DyeGuardError)
  })

  it('applies input rules, such as only touching dye-test queues', () => {
    const allowlist = { ReceiveMessage: ownQueue }
    expect(() =>
      checkCommand(
        'sqs',
        'ReceiveMessage',
        { QueueUrl: `${QUEUE.replace('orders', 'dyetest-me-abc-1234-0')}` },
        allowlist,
      ),
    ).not.toThrow()
    expect(() => checkCommand('sqs', 'ReceiveMessage', { QueueUrl: QUEUE }, allowlist)).toThrow(
      "dye-test blocked sqs:ReceiveMessage: orders isn't a dye-test queue (dyetest-*)",
    )
  })

  it('never lets a service client configure application resources', () => {
    const own = 'arn:aws:sns:us-east-1:111111111111:events:sub-1'
    ownSubscriptions.add(own)
    // An input that passes every rule: dye-test's own queue and subscription.
    const input = {
      QueueUrl: QUEUE.replace('orders', 'dyetest-me-abc123-11111111-0'),
      QueueName: 'dyetest-me-abc123-11111111-0',
      QueueNamePrefix: 'dyetest-me-',
      tags: { 'dye-test:managed': 'true' },
      Protocol: 'sqs',
      Endpoint: 'arn:aws:sqs:us-east-1:111111111111:dyetest-me-abc123-11111111-0',
      SubscriptionArn: own,
    }
    for (const [service, allowlist] of Object.entries(ALLOWLISTS)) {
      for (const command of Object.keys(allowlist)) {
        expect(() => checkCommand(service as never, command, input)).not.toThrow()
        expect(forbiddenReason({ service: service as never, command, input })).toBeUndefined()
      }
    }
  })

  it("only lets taps touch dye-test's own queues and subscriptions", () => {
    const app = { QueueUrl: QUEUE, QueueName: 'orders', tags: {} }
    for (const command of ['ReceiveMessage', 'DeleteMessage', 'DeleteQueue', 'TagQueue']) {
      expect(() => checkCommand('sqs', command, app)).toThrow("orders isn't a dye-test queue")
    }
    expect(() => checkCommand('sqs', 'CreateQueue', { QueueName: 'orders' })).toThrow(
      "orders isn't named dyetest-*",
    )
    expect(() => checkCommand('sqs', 'CreateQueue', { QueueName: 'dyetest-x' })).toThrow(
      'a new queue must be tagged dye-test:managed=true',
    )
    expect(() => checkCommand('sqs', 'ListQueues', {})).toThrow('needs QueueNamePrefix')
    expect(() =>
      checkCommand('sns', 'Subscribe', {
        Protocol: 'sqs',
        Endpoint: 'arn:aws:sqs:us-east-1:111111111111:orders',
      }),
    ).toThrow("only dye-test's own queues")
    expect(() =>
      checkCommand('sns', 'Subscribe', { Protocol: 'lambda', Endpoint: 'arn:x:dyetest-x' }),
    ).toThrow("only dye-test's own queues")
    expect(() =>
      checkCommand('sns', 'Unsubscribe', { SubscriptionArn: 'arn:aws:sns:us-east-1:1:app:sub' }),
    ).toThrow("isn't a subscription dye-test has seen on one of its own queues")
  })
})

describe('guardClient', () => {
  it('blocks a command before any request is sent', async () => {
    const { sent, config } = offline()
    const sqs = new SQSClient(config)
    guardClient(sqs, 'sqs')
    await expect(sqs.send(new PurgeQueueCommand({ QueueUrl: QUEUE }))).rejects.toThrow(
      DyeGuardError,
    )
    expect(sent).toHaveLength(0)
    await expect(
      sqs.send(new SendMessageCommand({ QueueUrl: QUEUE, MessageBody: 'x' })),
    ).rejects.toThrow('offline')
    expect(sent).toHaveLength(1)
  })

  it('sends ExpectedBucketOwner on every S3 call', async () => {
    const { sent, config } = offline()
    const s3 = new S3Client({ ...config, forcePathStyle: true })
    guardClient(s3, 's3', { account: '111111111111' })
    await s3.send(new HeadObjectCommand({ Bucket: 'b', Key: 'k' })).catch(() => {})
    await s3
      .send(new GetObjectCommand({ Bucket: 'b', Key: 'k', ExpectedBucketOwner: '222222222222' }))
      .catch(() => {})
    expect(sent.map((r) => r.headers['x-amz-expected-bucket-owner'])).toEqual([
      '111111111111',
      '222222222222',
    ])
  })

  it('logs each command with its target, never the payload', async () => {
    const { config } = offline()
    const lines: string[] = []
    const sqs = new SQSClient(config)
    guardClient(sqs, 'sqs', { log: createLogger('debug', (line) => lines.push(line)) })
    await sqs
      .send(new SendMessageCommand({ QueueUrl: QUEUE, MessageBody: 'secret' }))
      .catch(() => {})
    expect(lines).toEqual([`dye: aws sqs SendMessage ${QUEUE}`])
  })

  it('describes targets for every service', () => {
    expect(describeTarget({ Bucket: 'b', Key: 'k/1' })).toBe('b/k/1')
    expect(describeTarget({ StreamName: 's' })).toBe('s')
    expect(describeTarget({ TopicArn: 'arn:t' })).toBe('arn:t')
    expect(describeTarget({ TableName: 't' })).toBe('t')
    expect(describeTarget({ ShardIterator: 'x' })).toBe('')
  })
})

describe('clientFor', () => {
  it('makes one client per session config and service', () => {
    const a = offline().config
    const b = offline().config
    const first = clientFor({ awsConfig: a, account: '1', log }, 'sqs', (c) => new SQSClient(c))
    const again = clientFor({ awsConfig: a, account: '1', log }, 'sqs', (c) => new SQSClient(c))
    const other = clientFor({ awsConfig: b, account: '1', log }, 'sqs', (c) => new SQSClient(c))
    expect(again).toBe(first)
    expect(other).not.toBe(first)
  })

  it("can't create anything where the environment doesn't allow taps (R9)", async () => {
    const { sent, config } = offline()
    setClientPolicy(config, { createTaps: false })
    const ctx = { awsConfig: config, account: '1', log }
    const sqs = clientFor(ctx, 'sqs', (c) => new SQSClient(c))
    const queue = {
      QueueName: 'dyetest-me-abc123-11111111-0',
      tags: { 'dye-test:managed': 'true' },
    }
    await expect(sqs.send(new CreateQueueCommand(queue))).rejects.toThrow(
      "dye-test blocked sqs:CreateQueue: this environment doesn't let dye-test create resources (createTaps is off, R9)",
    )
    const sns = clientFor(ctx, 'sns', (c) => new SNSClient(c))
    await expect(
      sns.send(
        new SubscribeCommand({
          TopicArn: 'arn:aws:sns:us-east-1:111111111111:events',
          Protocol: 'sqs',
          Endpoint: 'arn:aws:sqs:us-east-1:111111111111:dyetest-me-abc123-11111111-0',
        }),
      ),
    ).rejects.toThrow('createTaps is off, R9')
    expect(sent).toHaveLength(0)
    // Sources still work.
    await expect(
      sqs.send(new SendMessageCommand({ QueueUrl: QUEUE, MessageBody: 'x' })),
    ).rejects.toThrow('offline')

    for (const [service, commands] of Object.entries(CREATING)) {
      const narrow = allowlistFor(service as never, { createTaps: false })
      for (const command of commands ?? []) {
        expect(() => checkCommand(service as never, command, queue, narrow)).toThrow('R9')
      }
      expect(allowlistFor(service as never, { createTaps: true })).toBe(
        ALLOWLISTS[service as keyof typeof ALLOWLISTS],
      )
    }
  })

  it('gives every client the allowlist', async () => {
    const { sent, config } = offline()
    const sqs = clientFor({ awsConfig: config, account: '1', log }, 'sqs', (c) => new SQSClient(c))
    await expect(sqs.send(new PurgeQueueCommand({ QueueUrl: QUEUE }))).rejects.toThrow(
      DyeGuardError,
    )
    expect(sent).toHaveLength(0)
  })

  it('gives up on a connection after 5 s, so a stuck handshake is retried, not waited on', async () => {
    const awsConfig = {
      region: 'us-east-1',
      credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
    }
    let given: Record<string, unknown> = {}
    const sqs = clientFor({ awsConfig, account: '1', log }, 'sqs', (c) => {
      given = c
      return new SQSClient(c)
    })
    expect(given.requestHandler).toEqual({ connectionTimeout: CONNECT_TIMEOUT_MS })
    expect(CONNECT_TIMEOUT_MS).toBe(5_000)
    // The SDK builds its HTTP handler from those options.
    const handler = sqs.config.requestHandler as unknown as {
      configProvider: Promise<{ connectionTimeout?: number }>
    }
    expect((await handler.configProvider).connectionTimeout).toBe(5_000)
    // A handler the session already has is kept, and the session's config isn't changed.
    const custom = { handle: async () => ({ response: {} }) }
    expect(clientConfig({ requestHandler: custom }).requestHandler).toBe(custom)
    expect(awsConfig).not.toHaveProperty('requestHandler')
  })
})

describe('the hard-rule recorder', () => {
  let recorder: ReturnType<typeof recordAwsCommands> | undefined
  afterEach(() => recorder?.stop())

  it('records what is sent and flags commands the hard rules forbid', async () => {
    recorder = recordAwsCommands()
    const { config } = offline()
    const sqs = new SQSClient(config)
    // A deliberately too-permissive allowlist: the recorder must still catch it.
    guardClient(sqs, 'sqs', { allowlist: { SendMessage: true, SetQueueAttributes: true } })
    await sqs.send(new SendMessageCommand({ QueueUrl: QUEUE, MessageBody: 'x' })).catch(() => {})
    await sqs
      .send(new SetQueueAttributesCommand({ QueueUrl: QUEUE, Attributes: { DelaySeconds: '5' } }))
      .catch(() => {})
    expect(recorder.names()).toEqual(['sqs:SendMessage', 'sqs:SetQueueAttributes'])
    expect(recorder.violations()).toEqual([
      expect.stringContaining(
        'sqs:SetQueueAttributes {"QueueUrl":"https://sqs.us-east-1.amazonaws.com/111111111111/orders"',
      ),
    ])
  })

  it('knows the rules for each service', () => {
    const reason = (service: string, command: string, input = {}) =>
      forbiddenReason({ service: service as never, command, input })
    expect(reason('s3', 'PutBucketNotificationConfiguration')).toMatch(/^R4/)
    expect(reason('s3', 'DeleteObject')).toBeUndefined()
    expect(reason('kinesis', 'RegisterStreamConsumer')).toMatch(/^R4/)
    expect(reason('dynamodb', 'UpdateItem')).toMatch(/^R4/)
    expect(reason('sqs', 'DeleteQueue', { QueueUrl: `${QUEUE}` })).toMatch(/^R3/)
    expect(reason('sqs', 'DeleteQueue', { QueueUrl: `${QUEUE}/../dyetest-x` })).toBeUndefined()
    expect(reason('sqs', 'CreateQueue', { QueueName: 'orders' })).toMatch(/^R5/)
    expect(reason('sns', 'Subscribe', { Endpoint: 'arn:aws:sqs:r:1:orders' })).toMatch(/^R4/)
    expect(reason('sns', 'Subscribe', { Endpoint: 'arn:aws:sqs:r:1:dyetest-me' })).toBeUndefined()
    expect(reason('sts', 'AssumeRole')).toMatch(/^R1/)
  })
})
