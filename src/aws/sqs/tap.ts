import { DyeTapError } from '../../core/errors'
import type { TapAdapter } from '../../core/taps/types'
import { logsFallback } from '../discover'
import { sqsAdapter } from './index'

/**
 * An SQS queue as a checkpoint, only ever watched through the logs of the Lambdas that read it
 * (spec §9.9): reading the queue itself would take messages from the service that consumes it (R3).
 */
export const sqsTapAdapter: TapAdapter = {
  service: 'sqs',
  scheme: 'sqs',
  logsOnly:
    "dye-test never reads an application's queue, which would take messages from the service that consumes it (R3)",
  resolve: (ctx, name) => sqsAdapter.resolve(ctx, name),
  identity: (target) => target.arn ?? target.target,
  fallback: (ctx, target, options) => logsFallback(ctx, 'sqs', target, options),
  async open() {
    throw new DyeTapError('SQS queues are only watched through logs (R3).')
  },
}
