import {
  GetRecordsCommand,
  GetShardIteratorCommand,
  KinesisClient,
  PutRecordCommand,
} from '@aws-sdk/client-kinesis'
import {
  type AdapterContext,
  type CheckpointOptions,
  type CheckpointRef,
  defineRef,
  type KeyValue,
  type RefName,
  type Resolved,
  requestMidpoint,
  type SourceAdapter,
  type SourceRef,
} from '../../core/adapters'
import { isArn } from '../../core/arn'
import { DyeConfigError } from '../../core/errors'
import type { Timestamp } from '../../core/trace/trace'
import { clientFor } from '../clients'
import { checkPutOptions, encodePayload, sendOptions } from '../encode'
import { arnFor, checkedArn, checkRefName, explainAwsError } from '../resources'
import { kinesisTapAdapter } from './tap'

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

  async put(ctx, target, { payload, options, dye }) {
    checkPutOptions('Kinesis', options, ['partitionKey', 'explicitHashKey', 'readback'])
    const client = kinesisClient(ctx)
    const stream = streamParams(target)
    const partitionKey = options.partitionKey ?? dye
    const started = ctx.clock.now()
    let shardId: string
    let sequenceNumber: string
    try {
      const out = await client.send(
        new PutRecordCommand({
          ...stream,
          Data: encodePayload(payload, 'Kinesis').bytes,
          PartitionKey: partitionKey,
          ...(options.explicitHashKey ? { ExplicitHashKey: options.explicitHashKey } : {}),
        }),
        sendOptions(ctx),
      )
      shardId = out.ShardId ?? ''
      sequenceNumber = out.SequenceNumber ?? ''
    } catch (error) {
      throw explainAwsError(error, {
        action: 'kinesis:PutRecord',
        resource: `Stream ${target.name}`,
      })
    }
    const local = requestMidpoint(started, ctx.clock.now())
    const meta: Record<string, unknown> = { shardId, sequenceNumber, partitionKey }
    if (options.readback === false) return { at: local, meta }

    const readback = await readBack(ctx, client, stream, shardId, sequenceNumber)
    if ('at' in readback) return { at: readback.at, meta }
    return { at: local, meta: { ...meta, readback: readback.problem } }
  },
}

function kinesisClient(ctx: AdapterContext): KinesisClient {
  return clientFor(ctx, 'kinesis', (config) => new KinesisClient(config))
}

function streamParams(target: Resolved): { StreamName: string } | { StreamARN: string } {
  return isArn(target.target) ? { StreamARN: target.target } : { StreamName: target.target }
}

/**
 * Reads back the record just written, for the time it reached Kinesis (spec §7.3). It costs one
 * `GetShardIterator` and one `GetRecords` on the record's own shard. Any problem, a throttle
 * included, falls back to the local time and never fails the put.
 */
async function readBack(
  ctx: AdapterContext,
  client: KinesisClient,
  stream: { StreamName: string } | { StreamARN: string },
  shardId: string,
  sequenceNumber: string,
): Promise<{ at: Timestamp } | { problem: string }> {
  try {
    const { ShardIterator } = await client.send(
      new GetShardIteratorCommand({
        ...stream,
        ShardId: shardId,
        ShardIteratorType: 'AT_SEQUENCE_NUMBER',
        StartingSequenceNumber: sequenceNumber,
      }),
      sendOptions(ctx),
    )
    const { Records = [] } = await client.send(
      new GetRecordsCommand({
        ShardIterator,
        Limit: 1,
        ...('StreamARN' in stream ? { StreamARN: stream.StreamARN } : {}),
      }),
      sendOptions(ctx),
    )
    const record = Records[0]
    const arrived = record?.ApproximateArrivalTimestamp
    if (!arrived || record.SequenceNumber !== sequenceNumber) {
      return { problem: 'readback: the record wasn’t returned' }
    }
    return {
      at: {
        ms: arrived.getTime(),
        clock: 'aws',
        precisionMs: 1,
        source: 'kinesis ApproximateArrivalTimestamp',
      },
    }
  } catch (error) {
    if (ctx.signal?.aborted) throw error
    const name = (error as { name?: string }).name ?? 'Error'
    ctx.log.debug(`kinesis readback failed: ${name}: ${(error as Error).message}`)
    return { problem: `readback failed: ${name}` }
  }
}

/** A Kinesis stream as a checkpoint: read by a tap (spec §9.4, M3). */
export interface KinesisCheckpointOptions extends CheckpointOptions {
  /** Path to the dye in each record, e.g. `$.body.orderId`. */
  correlate: string
  /** Read only the shard this key maps to: a key, or a function of the dyes. */
  partitionKey?: KeyValue<string>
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
      adapter: kinesisTapAdapter,
      correlate,
      options: { ...rest, ...(partitionKey !== undefined ? { partitionKey } : {}) },
    },
  })
}

export const kinesis = { stream }
