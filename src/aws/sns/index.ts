import { randomUUID } from 'node:crypto'
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns'
import {
  type AdapterContext,
  type CheckpointOptions,
  type CheckpointRef,
  defineRef,
  type RefName,
  type SourceAdapter,
  type SourceRef,
} from '../../core/adapters'
import { isArn } from '../../core/arn'
import { DyeConfigError } from '../../core/errors'
import { clientFor } from '../clients'
import { checkPutOptions, encodeText, messageAttributes, sendOptions } from '../encode'
import { arnFor, checkedArn, checkRefName, explainAwsError } from '../resources'
import { snsTapAdapter } from './tap'

export const snsAdapter: SourceAdapter = {
  service: 'sns',
  scheme: 'sns',

  async resolve(ctx, name) {
    if (isArn(name)) {
      const arn = checkedArn(ctx, name, 'sns')
      return {
        service: 'sns',
        name: arn.resource,
        target: name,
        arn: name,
        account: arn.account,
        region: arn.region,
        fifo: arn.resource.endsWith('.fifo'),
      }
    }
    const arn = arnFor(ctx, 'sns', name)
    return {
      service: 'sns',
      name,
      target: arn,
      arn,
      account: ctx.account,
      region: ctx.environment.region,
      fifo: name.endsWith('.fifo'),
    }
  },

  async put(ctx, target, { payload, options, marker, dye }) {
    checkPutOptions('SNS', options, ['attributes', 'subject', 'groupId', 'dedupId'])
    const attributes = messageAttributes(options.attributes, marker, ctx)
    let out: { MessageId?: string; SequenceNumber?: string }
    try {
      out = await snsClient(ctx).send(
        new PublishCommand({
          TopicArn: target.target,
          Message: encodeText(payload, 'SNS'),
          ...(options.subject ? { Subject: options.subject } : {}),
          ...(attributes ? { MessageAttributes: attributes } : {}),
          ...(target.fifo
            ? {
                MessageGroupId: options.groupId ?? dye,
                MessageDeduplicationId: options.dedupId ?? randomUUID(),
              }
            : {}),
        }),
        sendOptions(ctx),
      )
    } catch (error) {
      throw explainAwsError(error, { action: 'sns:Publish', resource: `Topic ${target.name}` })
    }
    return {
      meta: {
        messageId: out.MessageId,
        ...(out.SequenceNumber ? { sequenceNumber: out.SequenceNumber } : {}),
      },
    }
  },
}

function snsClient(ctx: AdapterContext): SNSClient {
  return clientFor(ctx, 'sns', (config) => new SNSClient(config))
}

/** An SNS topic as a checkpoint: observed by a tap queue (spec §9.3, M3). */
export interface SnsCheckpointOptions extends CheckpointOptions {
  /** Path to the dye in each message, e.g. `$.body.orderId`. */
  correlate: string
  /** `dye-prefix` filters the tap's subscription to test messages (spec §9.3). */
  filter?: 'none' | 'dye-prefix'
  /** Log groups to watch it through where createTaps is off, instead of the ones found. */
  logs?: string | readonly string[]
}

/** An SNS topic: a source, and with `correlate` also a checkpoint (spec §7.3, §7.4). */
function topic(name: RefName): SourceRef
function topic(name: RefName, options: SnsCheckpointOptions): SourceRef & CheckpointRef
function topic(name: RefName, options?: SnsCheckpointOptions): SourceRef {
  checkRefName('sns.topic', name)
  if (!options) return defineRef({ service: 'sns', name, adapter: snsAdapter, source: snsAdapter })
  const { correlate, filter, logs, ...rest } = options
  if (typeof correlate !== 'string' || correlate === '') {
    throw new DyeConfigError('An sns.topic checkpoint needs correlate, e.g. "$.body.orderId".')
  }
  return defineRef({
    service: 'sns',
    name,
    adapter: snsAdapter,
    source: snsAdapter,
    checkpoint: {
      kind: 'tap' as const,
      adapter: snsTapAdapter,
      correlate,
      options: {
        ...rest,
        ...(filter !== undefined ? { filter } : {}),
        ...(logs !== undefined ? { logs: typeof logs === 'string' ? [logs] : [...logs] } : {}),
      },
    },
  })
}

export const sns = { topic }
