// Throwaway "application" resources in LocalStack for integration tests. They're created with plain
// SDK clients, outside dye-test, the way a real system's infrastructure would be. dye-test itself
// is never allowed to create or delete them (spec §1.4).

import { randomBytes } from 'node:crypto'
import {
  CloudWatchLogsClient,
  CreateLogGroupCommand,
  CreateLogStreamCommand,
  DeleteLogGroupCommand,
  PutLogEventsCommand,
} from '@aws-sdk/client-cloudwatch-logs'
import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
  waitUntilTableExists,
} from '@aws-sdk/client-dynamodb'
import {
  CreateEventBusCommand,
  DeleteEventBusCommand,
  DeleteRuleCommand,
  EventBridgeClient,
  PutRuleCommand,
  PutTargetsCommand,
  RemoveTargetsCommand,
} from '@aws-sdk/client-eventbridge'
import {
  CreateStreamCommand,
  DeleteStreamCommand,
  KinesisClient,
  waitUntilStreamExists,
} from '@aws-sdk/client-kinesis'
import {
  CreateEventSourceMappingCommand,
  CreateFunctionCommand,
  DeleteEventSourceMappingCommand,
  DeleteFunctionCommand,
  LambdaClient,
} from '@aws-sdk/client-lambda'
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectsCommand,
  ListObjectVersionsCommand,
  PutBucketVersioningCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import {
  CreateTopicCommand,
  DeleteTopicCommand,
  SNSClient,
  SubscribeCommand,
} from '@aws-sdk/client-sns'
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  type Message,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs'

export const endpoint = process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566'
export const REGION = 'us-east-1'
export const LOCALSTACK_ACCOUNT = '000000000000'

const config = {
  region: REGION,
  endpoint,
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  forcePathStyle: true,
  // As for dye-test's own clients: a handshake that never completes is retried, not waited on.
  requestHandler: { connectionTimeout: 5_000 },
}

export const plain = {
  sqs: new SQSClient(config),
  sns: new SNSClient(config),
  kinesis: new KinesisClient(config),
  s3: new S3Client(config),
  dynamodb: new DynamoDBClient(config),
  eventbridge: new EventBridgeClient(config),
  logs: new CloudWatchLogsClient(config),
  lambda: new LambdaClient(config),
}

/** A zip holding one file, stored uncompressed: enough for LocalStack to accept a function. */
function zipOf(name: string, content: string): Uint8Array {
  const data = Buffer.from(content)
  const file = Buffer.from(name)
  let crc = 0xffffffff
  for (const byte of data) {
    crc ^= byte
    for (let k = 0; k < 8; k++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
  }
  crc = (crc ^ 0xffffffff) >>> 0
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(10, 4)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(data.length, 18)
  local.writeUInt32LE(data.length, 22)
  local.writeUInt16LE(file.length, 26)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(10, 4)
  central.writeUInt16LE(10, 6)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(data.length, 20)
  central.writeUInt32LE(data.length, 24)
  central.writeUInt16LE(file.length, 28)
  const head = Buffer.concat([local, file, data])
  const dir = Buffer.concat([central, file])
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(dir.length, 12)
  end.writeUInt32LE(head.length, 16)
  return Buffer.concat([head, dir, end])
}

export interface Queue {
  name: string
  url: string
  arn: string
}

/** Creates resources named `it-<label>-<random>-…`; `destroy()` removes them all. */
export function localstackResources(label: string) {
  const prefix = `it-${label}-${randomBytes(3).toString('hex')}`
  const undo: (() => Promise<unknown>)[] = []

  return {
    prefix,

    async queue(name: string): Promise<Queue> {
      const full = `${prefix}-${name}`
      const fifo = full.endsWith('.fifo')
      const { QueueUrl = '' } = await plain.sqs.send(
        new CreateQueueCommand({
          QueueName: full,
          ...(fifo ? { Attributes: { FifoQueue: 'true' } } : {}),
        }),
      )
      undo.push(() => plain.sqs.send(new DeleteQueueCommand({ QueueUrl })))
      const { Attributes } = await plain.sqs.send(
        new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ['QueueArn'] }),
      )
      return { name: full, url: QueueUrl, arn: Attributes?.QueueArn ?? '' }
    },

    async topic(name: string): Promise<{ name: string; arn: string }> {
      const full = `${prefix}-${name}`
      const fifo = full.endsWith('.fifo')
      const { TopicArn = '' } = await plain.sns.send(
        new CreateTopicCommand({
          Name: full,
          ...(fifo ? { Attributes: { FifoTopic: 'true' } } : {}),
        }),
      )
      undo.push(() => plain.sns.send(new DeleteTopicCommand({ TopicArn })))
      return { name: full, arn: TopicArn }
    },

    /**
     * Subscribes a queue to a topic. By default the SNS envelope is kept (raw delivery off), like a
     * tap; `raw: true` delivers the bare message, as an application's own subscription might.
     */
    async subscribe(
      topicArn: string,
      queue: Queue,
      options: { raw?: boolean } = {},
    ): Promise<void> {
      await plain.sns.send(
        new SubscribeCommand({
          TopicArn: topicArn,
          Protocol: 'sqs',
          Endpoint: queue.arn,
          ...(options.raw ? { Attributes: { RawMessageDelivery: 'true' } } : {}),
        }),
      )
    },

    /**
     * A Lambda function that never runs (LocalStack has no Docker for it here), with its log group.
     * `write` logs lines as the function would. `logGroup` sets a custom group, as LoggingConfig does.
     */
    async lambda(
      name: string,
      options: { logGroup?: boolean } = {},
    ): Promise<{
      name: string
      arn: string
      logGroup: string
      write(...lines: string[]): Promise<void>
    }> {
      const full = `${prefix}-${name}`
      const group = options.logGroup ? `/custom/${full}` : `/aws/lambda/${full}`
      const { FunctionArn = '' } = await plain.lambda.send(
        new CreateFunctionCommand({
          FunctionName: full,
          Runtime: 'nodejs22.x',
          Handler: 'index.handler',
          Role: `arn:aws:iam::${LOCALSTACK_ACCOUNT}:role/it`,
          Code: { ZipFile: zipOf('index.js', 'exports.handler = async () => {}') },
          ...(options.logGroup ? { LoggingConfig: { LogFormat: 'JSON', LogGroup: group } } : {}),
        }),
      )
      undo.push(() => plain.lambda.send(new DeleteFunctionCommand({ FunctionName: full })))
      const logs = await this.logGroup(group, { exact: true })
      return { name: full, arn: FunctionArn, logGroup: group, write: logs.write }
    },

    /** Feeds a queue to a function, as an event source mapping. */
    async feed(queue: Queue, functionName: string): Promise<void> {
      const { UUID } = await plain.lambda.send(
        new CreateEventSourceMappingCommand({
          FunctionName: functionName,
          EventSourceArn: queue.arn,
        }),
      )
      undo.push(() => plain.lambda.send(new DeleteEventSourceMappingCommand({ UUID })))
    },

    /** Subscribes a Lambda function to a topic. */
    async subscribeLambda(topicArn: string, functionArn: string): Promise<void> {
      await plain.sns.send(
        new SubscribeCommand({ TopicArn: topicArn, Protocol: 'lambda', Endpoint: functionArn }),
      )
    },

    /** A log group with one stream; `write` logs lines to it now, as a service would. */
    async logGroup(
      name: string,
      options: { exact?: boolean } = {},
    ): Promise<{ name: string; write(...lines: string[]): Promise<void> }> {
      const full = options.exact ? name : `/${prefix}/${name}`
      await plain.logs.send(new CreateLogGroupCommand({ logGroupName: full }))
      await plain.logs.send(
        new CreateLogStreamCommand({ logGroupName: full, logStreamName: 'app' }),
      )
      undo.push(() => plain.logs.send(new DeleteLogGroupCommand({ logGroupName: full })))
      return {
        name: full,
        async write(...lines: string[]) {
          const now = Date.now()
          await plain.logs.send(
            new PutLogEventsCommand({
              logGroupName: full,
              logStreamName: 'app',
              logEvents: lines.map((message, i) => ({ timestamp: now + i, message })),
            }),
          )
        },
      }
    },

    async bus(name: string): Promise<{ name: string; arn: string }> {
      const full = `${prefix}-${name}`
      const { EventBusArn = '' } = await plain.eventbridge.send(
        new CreateEventBusCommand({ Name: full }),
      )
      undo.push(() => plain.eventbridge.send(new DeleteEventBusCommand({ Name: full })))
      return { name: full, arn: EventBusArn }
    },

    /** A rule on a bus that sends matching events to a function. */
    async ruleToLambda(
      bus: string,
      pattern: Record<string, unknown>,
      functionArn: string,
    ): Promise<string> {
      return this.rule(bus, pattern, { name: '', url: '', arn: functionArn })
    },

    /** A rule on a bus that copies matching events to a queue, as an application's rule might. */
    async rule(bus: string, pattern: Record<string, unknown>, queue: Queue): Promise<string> {
      const name = `${prefix}-rule-${randomBytes(2).toString('hex')}`
      await plain.eventbridge.send(
        new PutRuleCommand({
          Name: name,
          EventBusName: bus,
          EventPattern: JSON.stringify(pattern),
        }),
      )
      await plain.eventbridge.send(
        new PutTargetsCommand({
          Rule: name,
          EventBusName: bus,
          Targets: [{ Id: 'queue', Arn: queue.arn }],
        }),
      )
      undo.push(async () => {
        await plain.eventbridge.send(
          new RemoveTargetsCommand({ Rule: name, EventBusName: bus, Ids: ['queue'] }),
        )
        await plain.eventbridge.send(new DeleteRuleCommand({ Name: name, EventBusName: bus }))
      })
      return name
    },

    async stream(name: string, shards = 1): Promise<{ name: string; arn: string }> {
      const full = `${prefix}-${name}`
      await plain.kinesis.send(new CreateStreamCommand({ StreamName: full, ShardCount: shards }))
      undo.push(() =>
        plain.kinesis.send(
          new DeleteStreamCommand({ StreamName: full, EnforceConsumerDeletion: true }),
        ),
      )
      await waitUntilStreamExists(
        { client: plain.kinesis, maxWaitTime: 60, minDelay: 1 },
        { StreamName: full },
      )
      return { name: full, arn: `arn:aws:kinesis:${REGION}:${LOCALSTACK_ACCOUNT}:stream/${full}` }
    },

    async bucket(name: string, options: { versioned?: boolean } = {}): Promise<string> {
      const full = `${prefix}-${name}`
      await plain.s3.send(new CreateBucketCommand({ Bucket: full }))
      undo.push(async () => {
        await emptyBucket(full)
        await plain.s3.send(new DeleteBucketCommand({ Bucket: full }))
      })
      if (options.versioned) {
        await plain.s3.send(
          new PutBucketVersioningCommand({
            Bucket: full,
            VersioningConfiguration: { Status: 'Enabled' },
          }),
        )
      }
      return full
    },

    async table(name: string, keys: { pk: string; sk?: string }): Promise<string> {
      const full = `${prefix}-${name}`
      await plain.dynamodb.send(
        new CreateTableCommand({
          TableName: full,
          BillingMode: 'PAY_PER_REQUEST',
          KeySchema: [
            { AttributeName: keys.pk, KeyType: 'HASH' },
            ...(keys.sk ? [{ AttributeName: keys.sk, KeyType: 'RANGE' as const }] : []),
          ],
          AttributeDefinitions: [
            { AttributeName: keys.pk, AttributeType: 'S' },
            ...(keys.sk ? [{ AttributeName: keys.sk, AttributeType: 'S' as const }] : []),
          ],
        }),
      )
      undo.push(() => plain.dynamodb.send(new DeleteTableCommand({ TableName: full })))
      await waitUntilTableExists(
        { client: plain.dynamodb, maxWaitTime: 30, minDelay: 1 },
        { TableName: full },
      )
      return full
    },

    /** Removes everything created, newest first. Failures are ignored: LocalStack is disposable. */
    async destroy(): Promise<void> {
      for (const step of undo.reverse()) await step().catch(() => {})
    },
  }
}

/** Sends a message with plain SQS, as a stand-in for the application. */
export async function sendPlain(queueUrl: string, body: string): Promise<void> {
  await plain.sqs.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: body }))
}

/** Receives what's on a queue with plain SQS, as test plumbing. */
export async function receivePlain(queueUrl: string, waitSeconds = 1): Promise<Message[]> {
  const { Messages = [] } = await plain.sqs.send(
    new ReceiveMessageCommand({
      QueueUrl: queueUrl,
      MaxNumberOfMessages: 10,
      WaitTimeSeconds: waitSeconds,
      MessageAttributeNames: ['All'],
      MessageSystemAttributeNames: ['All'],
    }),
  )
  return Messages
}

async function emptyBucket(bucket: string): Promise<void> {
  const listing = await plain.s3.send(new ListObjectVersionsCommand({ Bucket: bucket }))
  const objects = [...(listing.Versions ?? []), ...(listing.DeleteMarkers ?? [])].map((v) => ({
    Key: v.Key ?? '',
    ...(v.VersionId ? { VersionId: v.VersionId } : {}),
  }))
  if (objects.length > 0) {
    await plain.s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objects } }))
  }
}
