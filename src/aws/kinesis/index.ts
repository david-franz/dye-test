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

export const kinesisAdapter: SourceAdapter = {
  service: 'kinesis',
  scheme: 'kinesis',

  async resolve(ctx, name) {
    if (isArn(name)) {
      const arn = checkedArn(ctx, name, 'kinesis')
      const stream = arn.resource.replace(/^stream\//, '')
      return {
        service: 'kinesis',
        name: stream,
        target: name,
        arn: name,
        account: arn.account,
        region: arn.region,
        fifo: false,
      }
    }
    return {
      service: 'kinesis',
      name,
      target: name,
      arn: arnFor(ctx, 'kinesis', `stream/${name}`),
      account: ctx.account,
      region: ctx.environment.region,
      fifo: false,
    }
  },

  async put() {
    throw new DyeConfigError('Kinesis puts arrive in M2 step 2.')
  },
}

/** A Kinesis stream as a checkpoint: read by a tap (spec §9.4, M3). */
export interface KinesisCheckpointOptions extends CheckpointOptions {
  /** Path to the dye in each record, e.g. `$.body.orderId`. */
  correlate: string
  /** Read only the shard this key maps to. */
  partitionKey?: string
}

/** A Kinesis stream: a source, and with `correlate` also a checkpoint (spec §7.3, §7.4). */
function stream(name: RefName): SourceRef
function stream(name: RefName, options: KinesisCheckpointOptions): SourceRef & CheckpointRef
function stream(name: RefName, options?: KinesisCheckpointOptions): SourceRef {
  checkRefName('kinesis.stream', name)
  if (!options)
    return defineRef({ service: 'kinesis', name, adapter: kinesisAdapter, source: kinesisAdapter })
  const { correlate, partitionKey, ...rest } = options
  if (typeof correlate !== 'string' || correlate === '') {
    throw new DyeConfigError('A kinesis.stream checkpoint needs correlate, e.g. "$.body.orderId".')
  }
  return defineRef({
    service: 'kinesis',
    name,
    adapter: kinesisAdapter,
    source: kinesisAdapter,
    checkpoint: {
      kind: 'tap' as const,
      correlate,
      options: { ...rest, ...(partitionKey !== undefined ? { partitionKey } : {}) },
    },
  })
}

export const kinesis = { stream }
