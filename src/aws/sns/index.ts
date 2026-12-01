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
import { arnFor, checkedArn, checkRefName } from '../resources'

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

  async put() {
    throw new DyeConfigError('SNS puts arrive in M2 step 2.')
  },
}

/** An SNS topic as a checkpoint: observed by a tap queue (spec §9.3, M3). */
export interface SnsCheckpointOptions extends CheckpointOptions {
  /** Path to the dye in each message, e.g. `$.body.orderId`. */
  correlate: string
  /** `dye-prefix` filters the tap's subscription to test messages (spec §9.3). */
  filter?: 'none' | 'dye-prefix'
}

/** An SNS topic: a source, and with `correlate` also a checkpoint (spec §7.3, §7.4). */
function topic(name: RefName): SourceRef
function topic(name: RefName, options: SnsCheckpointOptions): SourceRef & CheckpointRef
function topic(name: RefName, options?: SnsCheckpointOptions): SourceRef {
  checkRefName('sns.topic', name)
  if (!options) return defineRef({ service: 'sns', name, adapter: snsAdapter, source: snsAdapter })
  const { correlate, filter, ...rest } = options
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
      correlate,
      options: { ...rest, ...(filter !== undefined ? { filter } : {}) },
    },
  })
}

export const sns = { topic }
