import { randomUUID } from 'node:crypto'
import { GetQueueUrlCommand, SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs'
import {
  type CheckpointOptions,
  type CheckpointRef,
  defineRef,
  type RefName,
  type SourceAdapter,
  type SourceRef,
} from '../../core/adapters'
import { isArn } from '../../core/arn'
import { DyeConfigError } from '../../core/errors'
import { CONTAINS } from '../../core/taps/buffer'
import { type Duration, formatDuration, parseDuration } from '../../core/time/duration'
import { type ClientContext, clientFor } from '../clients'
import { checkPutOptions, encodeText, messageAttributes, sendOptions } from '../encode'
import { arnFor, checkedArn, checkRefName, explainAwsError } from '../resources'
import { sqsTapAdapter } from './tap'

export function sqsClient(ctx: ClientContext): SQSClient {
  return clientFor(ctx, 'sqs', (config) => new SQSClient(config))
}

export const sqsAdapter: SourceAdapter = {
  service: 'sqs',
  scheme: 'sqs',

  /** Looks up the queue URL, with the owner account when given an ARN (spec §4.4). */
  async resolve(ctx, name) {
    let queue = name
    let owner: string | undefined
    if (isArn(name)) {
      const arn = checkedArn(ctx, name, 'sqs')
      queue = arn.resource
      owner = arn.account
    }
    const account = owner ?? ctx.account
    let url: string | undefined
    try {
      const result = await sqsClient(ctx).send(
        new GetQueueUrlCommand({
          QueueName: queue,
          ...(owner ? { QueueOwnerAWSAccountId: owner } : {}),
        }),
        ctx.signal ? { abortSignal: ctx.signal } : {},
      )
      url = result.QueueUrl
    } catch (error) {
      throw explainAwsError(error, {
        action: 'sqs:GetQueueUrl',
        resource: `Queue ${queue} (account ${account}, ${ctx.environment.region})`,
      })
    }
    if (!url) throw new DyeConfigError(`GetQueueUrl returned no URL for queue ${queue}.`)
    return {
      service: 'sqs',
      name: queue,
      target: url,
      arn: owner ? name : arnFor(ctx, 'sqs', queue),
      account,
      region: ctx.environment.region,
      fifo: queue.endsWith('.fifo'),
    }
  },

  async put(ctx, target, { payload, options, marker, dye }) {
    checkPutOptions('SQS', options, ['attributes', 'groupId', 'dedupId', 'delay'])
    if (target.fifo && options.delay !== undefined) {
      throw new DyeConfigError(
        `Queue ${target.name} is FIFO, and SQS doesn't allow a per-message delay on FIFO queues.`,
      )
    }
    const attributes = messageAttributes(options.attributes, marker, ctx)
    const delay = options.delay !== undefined ? delaySeconds(options.delay) : undefined
    let out: { MessageId?: string; SequenceNumber?: string }
    try {
      out = await sqsClient(ctx).send(
        new SendMessageCommand({
          QueueUrl: target.target,
          MessageBody: encodeText(payload, 'SQS'),
          ...(attributes ? { MessageAttributes: attributes } : {}),
          ...(delay !== undefined ? { DelaySeconds: delay } : {}),
          ...(target.fifo
            ? {
                MessageGroupId: options.groupId ?? dye,
                MessageDeduplicationId: options.dedupId ?? randomUUID(),
              }
            : {}),
          ...(!target.fifo && options.groupId ? { MessageGroupId: options.groupId } : {}),
        }),
        sendOptions(ctx),
      )
    } catch (error) {
      throw explainAwsError(error, { action: 'sqs:SendMessage', resource: `Queue ${target.name}` })
    }
    return {
      meta: {
        messageId: out.MessageId,
        ...(out.SequenceNumber ? { sequenceNumber: out.SequenceNumber } : {}),
      },
    }
  },
}

/** SQS delays are whole seconds, up to 15 minutes. */
function delaySeconds(delay: Duration): number {
  const ms = parseDuration(delay, 'delay')
  if (ms % 1000 !== 0 || ms > 900_000) {
    throw new DyeConfigError(`delay must be whole seconds, up to 15m (got ${formatDuration(ms)}).`)
  }
  return ms / 1000
}

/** An SQS queue as a checkpoint: seen through the logs of the Lambdas that read it (spec §9.9). */
export interface SqsCheckpointOptions extends CheckpointOptions {
  /** A path into the message, or `contains` (the default): the dye anywhere in it. */
  correlate?: string
  /** The log groups that see it, when the Lambdas reading it can't be found. */
  logs?: string | readonly string[]
}

/**
 * An SQS queue: a source, and with options also a checkpoint, which is only ever seen through the
 * logs of the Lambdas that read it. dye-test never reads the queue itself: that would take
 * messages from the service that consumes it (spec §1.4 R3).
 */
function queue(name: RefName): SourceRef
function queue(name: RefName, options: SqsCheckpointOptions): SourceRef & CheckpointRef
function queue(name: RefName, options?: SqsCheckpointOptions): SourceRef {
  checkRefName('sqs.queue', name)
  if (!options) return defineRef({ service: 'sqs', name, adapter: sqsAdapter, source: sqsAdapter })
  const { correlate, logs, decode: _decode, ...rest } = options
  return defineRef({
    service: 'sqs',
    name,
    adapter: sqsAdapter,
    source: sqsAdapter,
    checkpoint: {
      kind: 'tap' as const,
      adapter: sqsTapAdapter,
      correlate: correlate ?? CONTAINS,
      options: {
        ...rest,
        ...(logs !== undefined ? { logs: typeof logs === 'string' ? [logs] : [...logs] } : {}),
      },
    },
  })
}

export const sqs = { queue }
