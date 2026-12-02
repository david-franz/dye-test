import { randomBytes } from 'node:crypto'
import { DescribeLogGroupsCommand } from '@aws-sdk/client-cloudwatch-logs'
import { DescribeTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DescribeEventBusCommand } from '@aws-sdk/client-eventbridge'
import { DescribeStreamSummaryCommand, KinesisClient } from '@aws-sdk/client-kinesis'
import { HeadBucketCommand } from '@aws-sdk/client-s3'
import { GetTopicAttributesCommand, SNSClient } from '@aws-sdk/client-sns'
import { CreateQueueCommand, DeleteQueueCommand } from '@aws-sdk/client-sqs'
import type { AdapterContext, Resolved, ServiceAdapter } from '../core/adapters'
import { isArn } from '../core/arn'
import type { Scheme } from '../core/uri'
import { PREFIX } from './allowlist'
import { clientFor } from './clients'
import { dynamodbAdapter } from './dynamodb'
import { sendOptions } from './encode'
import { eventbridgeAdapter, eventbridgeClient } from './eventbridge'
import { kinesisAdapter } from './kinesis'
import { logsAdapter, logsClient } from './logs'
import { explainAwsError } from './resources'
import { s3Adapter, s3Client } from './s3'
import { snsAdapter } from './sns'
import { TAGS } from './sns/tap'
import { sqsAdapter, sqsClient } from './sqs'

/**
 * `dye doctor`'s resource checks (spec §13.3): resolve the name as a run would, then make one
 * read-only call that fails when the resource is missing or the role can't see it.
 */

interface Check {
  adapter: ServiceAdapter
  /** The call, as `service:Action`, for the output and for errors. */
  action: string
  /** Makes the call. Undefined when resolving already did (SQS's GetQueueUrl). */
  call?: (ctx: AdapterContext, target: Resolved) => Promise<unknown>
}

const CHECKS: Readonly<Record<Scheme, Check>> = {
  kinesis: {
    adapter: kinesisAdapter,
    action: 'kinesis:DescribeStreamSummary',
    call: (ctx, target) =>
      clientFor(ctx, 'kinesis', (config) => new KinesisClient(config)).send(
        new DescribeStreamSummaryCommand(
          isArn(target.target) ? { StreamARN: target.target } : { StreamName: target.target },
        ),
        sendOptions(ctx),
      ),
  },
  sns: {
    adapter: snsAdapter,
    action: 'sns:GetTopicAttributes',
    call: (ctx, target) =>
      clientFor(ctx, 'sns', (config) => new SNSClient(config)).send(
        new GetTopicAttributesCommand({ TopicArn: target.target }),
        sendOptions(ctx),
      ),
  },
  sqs: { adapter: sqsAdapter, action: 'sqs:GetQueueUrl' },
  logs: {
    adapter: logsAdapter,
    action: 'logs:DescribeLogGroups',
    call: async (ctx, target) => {
      const { logGroups = [] } = await logsClient(ctx).send(
        new DescribeLogGroupsCommand({ logGroupNamePrefix: target.name }),
        sendOptions(ctx),
      )
      if (!logGroups.some((group) => group.logGroupName === target.name)) {
        throw Object.assign(new Error(`log group ${target.name} not found`), {
          name: 'ResourceNotFoundException',
        })
      }
    },
  },
  eventbridge: {
    adapter: eventbridgeAdapter,
    action: 'events:DescribeEventBus',
    call: (ctx, target) =>
      eventbridgeClient(ctx).send(
        new DescribeEventBusCommand({ Name: target.target }),
        sendOptions(ctx),
      ),
  },
  s3: {
    adapter: s3Adapter,
    action: 's3:HeadBucket',
    call: (ctx, target) =>
      s3Client(ctx).send(
        new HeadBucketCommand({ Bucket: target.target, ExpectedBucketOwner: target.account }),
        sendOptions(ctx),
      ),
  },
  dynamodb: {
    adapter: dynamodbAdapter,
    action: 'dynamodb:DescribeTable',
    call: (ctx, target) =>
      clientFor(ctx, 'dynamodb', (config) => new DynamoDBClient(config)).send(
        new DescribeTableCommand({ TableName: target.target }),
        sendOptions(ctx),
      ),
  },
}

export interface ResourceCheckResult {
  resolved: Resolved
  action: string
}

/** Resolves `name` and checks the resource exists and is visible. Throws a DyeError if not. */
export async function checkResource(
  ctx: AdapterContext,
  scheme: Scheme,
  name: string,
): Promise<ResourceCheckResult> {
  const check = CHECKS[scheme]
  const resolved = await check.adapter.resolve(ctx, name)
  if (check.call) {
    try {
      await check.call(ctx, resolved)
    } catch (error) {
      throw explainAwsError(error, { action: check.action, resource: describe(resolved) })
    }
  }
  return { resolved, action: check.action }
}

function describe(target: Resolved): string {
  const kind = {
    kinesis: 'Stream',
    sns: 'Topic',
    sqs: 'Queue',
    s3: 'Bucket',
    dynamodb: 'Table',
  }[target.service]
  return `${kind ?? target.service} ${target.name} (account ${target.account}, ${target.region})`
}

/** Whose probe queue it is, as tap queues are tagged (spec §9.3). */
export interface ProbeOwner {
  owner: string
  hostTag: string
}

/**
 * `dye doctor --probe-taps`: creates a tap queue, tagged as tap queues are so sweep would remove it
 * if this process died, and deletes it again. Returns the queue's name.
 */
export async function probeTapQueue(ctx: AdapterContext, who: ProbeOwner): Promise<string> {
  const sqs = sqsClient(ctx)
  const name = `${PREFIX}probe-${who.owner}-${randomBytes(3).toString('hex')}`.slice(0, 80)
  const now = new Date(ctx.clock.now()).toISOString()
  let url: string | undefined
  try {
    url = (
      await sqs.send(
        new CreateQueueCommand({
          QueueName: name,
          Attributes: { MessageRetentionPeriod: '60', SqsManagedSseEnabled: 'true' },
          tags: {
            [TAGS.managed]: 'true',
            [TAGS.owner]: who.owner,
            [TAGS.host]: who.hostTag,
            [TAGS.created]: now,
            [TAGS.heartbeat]: now,
          },
        }),
      )
    ).QueueUrl
  } catch (error) {
    throw explainAwsError(error, { action: 'sqs:CreateQueue', resource: `Queue ${name}` })
  }
  if (!url) throw new Error(`CreateQueue returned no URL for ${name}.`)
  try {
    await sqs.send(new DeleteQueueCommand({ QueueUrl: url }))
  } catch (error) {
    throw explainAwsError(error, { action: 'sqs:DeleteQueue', resource: `Queue ${name}` })
  }
  return name
}
