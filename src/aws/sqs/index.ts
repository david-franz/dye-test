import { GetQueueUrlCommand, SQSClient } from '@aws-sdk/client-sqs'
import {
  type AdapterContext,
  defineRef,
  type RefName,
  type SourceAdapter,
  type SourceRef,
} from '../../core/adapters'
import { isArn } from '../../core/arn'
import { DyeConfigError } from '../../core/errors'
import { clientFor } from '../clients'
import { arnFor, checkedArn, checkRefName, explainAwsError } from '../resources'

export function sqsClient(ctx: AdapterContext): SQSClient {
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

  async put() {
    throw new DyeConfigError('SQS puts arrive in M2 step 2.')
  },
}

/**
 * An SQS queue. Only a source: reading a queue would take messages from the service that
 * consumes it (spec §1.4 R3). Observe the next effect downstream instead.
 */
function queue(name: RefName): SourceRef {
  checkRefName('sqs.queue', name)
  return defineRef({ service: 'sqs', name, adapter: sqsAdapter, source: sqsAdapter })
}

export const sqs = { queue }
