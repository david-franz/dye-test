import {
  GetRecordsCommand,
  GetShardIteratorCommand,
  KinesisClient,
  ListShardsCommand,
  type Shard,
} from '@aws-sdk/client-kinesis'
import { mockClient } from 'aws-sdk-client-mock'
import { afterEach, describe, expect, it } from 'vitest'
import { hashKey, shardsFor } from '../../../src/aws/kinesis/hash'
import { kinesisTapAdapter, toObservation } from '../../../src/aws/kinesis/tap'
import type { Resolved } from '../../../src/core/adapters'
import type { TapHandle, TapHostContext, TapObservation } from '../../../src/core/taps/types'
import { FakeClock } from '../../helpers/fake-clock'
import { hostContext } from '../../helpers/fake-tap'

const HALF = '170141183460469231731687303715884105727'
const MAX = '340282366920938463463374607431768211455'
const RANGE = { SequenceNumberRange: { StartingSequenceNumber: '0' } }
const TWO_SHARDS: Shard[] = [
  {
    ShardId: 'shardId-000000000000',
    HashKeyRange: { StartingHashKey: '0', EndingHashKey: HALF },
    ...RANGE,
  },
  {
    ShardId: 'shardId-000000000001',
    HashKeyRange: { StartingHashKey: (BigInt(HALF) + 1n).toString(), EndingHashKey: MAX },
    ...RANGE,
  },
]

const kinesis = mockClient(KinesisClient)
const open: TapHandle[] = []
afterEach(async () => {
  for (const tap of open.splice(0)) await tap.release()
  kinesis.reset()
})

const stream: Resolved = {
  service: 'kinesis',
  name: 'orders-in',
  target: 'orders-in',
  arn: 'arn:aws:kinesis:us-east-1:111111111111:stream/orders-in',
  account: '111111111111',
  region: 'us-east-1',
  fifo: false,
}

function context(clock: FakeClock): TapHostContext {
  return {
    ...hostContext(clock),
    since: () => clock.now() - 5_000,
    claim: async () => ({ slot: 0, release: async () => {} }),
  }
}

const record = (n: number, body: unknown) => ({
  SequenceNumber: String(n),
  PartitionKey: 'pk',
  ApproximateArrivalTimestamp: new Date(Date.UTC(2026, 11, 1, 0, 0, n)),
  Data: new TextEncoder().encode(JSON.stringify(body)),
})

async function openTap(clock: FakeClock) {
  const seen: TapObservation[] = []
  const tap = await kinesisTapAdapter.open(context(clock), stream, {}, (o) => seen.push(o))
  open.push(tap)
  return { tap, seen }
}

/** Lets the readers' mocked calls settle without moving the clock. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

describe('shard selection', () => {
  it('maps a partition key to the shard whose hash range holds its MD5', () => {
    // LocalStack put "pk-1" on shard 1 of a two-shard stream.
    expect(shardsFor(TWO_SHARDS, 'pk-1').map((s) => s.ShardId)).toEqual(['shardId-000000000001'])
    expect(hashKey('pk-1') > BigInt(HALF)).toBe(true)
    for (const key of ['a', 'b', 'c', 'dye-01', 'order-42']) {
      expect(shardsFor(TWO_SHARDS, key)).toHaveLength(1)
    }
  })
})

describe('Kinesis tap', () => {
  it("reads every shard from the window's start, one GetRecords per shard per poll", async () => {
    const clock = new FakeClock()
    const since = clock.now() - 5_000
    kinesis.on(ListShardsCommand).resolves({ Shards: TWO_SHARDS })
    kinesis.on(GetShardIteratorCommand).callsFake(async (input) => ({
      ShardIterator: `it-${input.ShardId}`,
    }))
    kinesis.on(GetRecordsCommand).callsFake(async (input) => ({
      Records: input.ShardIterator === 'it-shardId-000000000001' ? [record(1, { a: 1 })] : [],
      NextShardIterator:
        input.ShardIterator === 'it-shardId-000000000001' ? 'next-1' : input.ShardIterator,
    }))
    const { tap, seen } = await openTap(clock)
    await tap.include?.('all')
    await settle()
    expect(kinesis.commandCalls(ListShardsCommand)[0]?.args[0].input).toEqual({
      StreamName: 'orders-in',
      ShardFilter: { Type: 'FROM_TIMESTAMP', Timestamp: new Date(since) },
    })
    expect(kinesis.commandCalls(GetShardIteratorCommand).map((c) => c.args[0].input)).toEqual([
      {
        StreamName: 'orders-in',
        ShardId: 'shardId-000000000000',
        ShardIteratorType: 'AT_TIMESTAMP',
        Timestamp: new Date(since),
      },
      {
        StreamName: 'orders-in',
        ShardId: 'shardId-000000000001',
        ShardIteratorType: 'AT_TIMESTAMP',
        Timestamp: new Date(since),
      },
    ])
    expect(seen.map((o) => o.body)).toEqual([{ a: 1 }])
    expect(kinesis.commandCalls(GetRecordsCommand)).toHaveLength(2)
    await clock.advance(1_999)
    await settle()
    expect(kinesis.commandCalls(GetRecordsCommand)).toHaveLength(2)
    await clock.advance(1)
    await settle()
    expect(kinesis.commandCalls(GetRecordsCommand)).toHaveLength(4)
    expect(tap.coversFrom()).toBe(since)
  })

  it('reads only the shard a partition key maps to', async () => {
    const clock = new FakeClock()
    kinesis.on(ListShardsCommand).resolves({ Shards: TWO_SHARDS })
    kinesis.on(GetShardIteratorCommand).resolves({ ShardIterator: 'it' })
    kinesis.on(GetRecordsCommand).resolves({ Records: [], NextShardIterator: 'it' })
    const { tap } = await openTap(clock)
    await tap.include?.({ partitionKey: 'pk-1' })
    await tap.include?.({ partitionKey: 'pk-1' })
    await settle()
    expect(
      kinesis.commandCalls(GetShardIteratorCommand).map((c) => c.args[0].input.ShardId),
    ).toEqual(['shardId-000000000001'])
  })

  it('backs off on throttles and counts them', async () => {
    const clock = new FakeClock()
    kinesis.on(ListShardsCommand).resolves({ Shards: [TWO_SHARDS[0] as never] })
    kinesis.on(GetShardIteratorCommand).resolves({ ShardIterator: 'it' })
    const throttle = Object.assign(new Error('Rate exceeded'), {
      name: 'ProvisionedThroughputExceededException',
    })
    kinesis.on(GetRecordsCommand).rejects(throttle)
    const { tap } = await openTap(clock)
    await tap.include?.('all')
    await settle()
    expect(tap.stats().throttles).toBe(1)
    await clock.advance(4_000) // 2 s poll × 2¹
    await settle()
    expect(tap.stats().throttles).toBe(2)
    await clock.advance(7_999) // then × 2²
    await settle()
    expect(tap.stats().throttles).toBe(2)
    await clock.advance(1)
    await settle()
    expect(tap.stats().throttles).toBe(3)
  })

  it('renews an expired iterator after the last record read', async () => {
    const clock = new FakeClock()
    kinesis.on(ListShardsCommand).resolves({ Shards: [TWO_SHARDS[0] as never] })
    kinesis.on(GetShardIteratorCommand).resolves({ ShardIterator: 'it' })
    kinesis
      .on(GetRecordsCommand)
      .resolvesOnce({ Records: [record(7, {})], NextShardIterator: 'it2' })
      .rejectsOnce(Object.assign(new Error('expired'), { name: 'ExpiredIteratorException' }))
      .resolves({ Records: [], NextShardIterator: 'it3' })
    const { tap } = await openTap(clock)
    await tap.include?.('all')
    await settle()
    await clock.advance(2_000)
    await settle()
    expect(kinesis.commandCalls(GetShardIteratorCommand).at(-1)?.args[0].input).toMatchObject({
      ShardIteratorType: 'AFTER_SEQUENCE_NUMBER',
      StartingSequenceNumber: '7',
    })
    expect(tap.stats().errors).toBe(0)
  })

  it('moves to the child shards when a shard closes', async () => {
    const clock = new FakeClock()
    const child = {
      ...TWO_SHARDS[0],
      ShardId: 'shardId-000000000002',
      ParentShardId: 'shardId-000000000000',
    }
    kinesis
      .on(ListShardsCommand)
      .resolvesOnce({ Shards: [TWO_SHARDS[0] as never] })
      .resolves({ Shards: [TWO_SHARDS[0] as never, child as never] })
    kinesis.on(GetShardIteratorCommand).callsFake(async (input) => ({
      ShardIterator: `it-${input.ShardId}`,
    }))
    kinesis
      .on(GetRecordsCommand)
      .callsFake(async (input) =>
        input.ShardIterator === 'it-shardId-000000000000'
          ? { Records: [record(1, { from: 'parent' })] }
          : { Records: [record(2, { from: 'child' })], NextShardIterator: 'more' },
      )
    const { tap, seen } = await openTap(clock)
    await tap.include?.('all')
    await settle()
    await settle()
    expect(seen.map((o) => o.body)).toEqual([{ from: 'parent' }, { from: 'child' }])
  })

  it('stops polling while paused', async () => {
    const clock = new FakeClock()
    kinesis.on(ListShardsCommand).resolves({ Shards: [TWO_SHARDS[0] as never] })
    kinesis.on(GetShardIteratorCommand).resolves({ ShardIterator: 'it' })
    kinesis.on(GetRecordsCommand).resolves({ Records: [], NextShardIterator: 'it' })
    const { tap } = await openTap(clock)
    await tap.include?.('all')
    await settle()
    tap.pause()
    await clock.advance(10_000)
    await settle()
    expect(kinesis.commandCalls(GetRecordsCommand)).toHaveLength(1)
    tap.resume()
    await settle()
    expect(kinesis.commandCalls(GetRecordsCommand)).toHaveLength(2)
  })
})

describe('Kinesis observations', () => {
  it('carry the arrival time, the shard and sequence, and base64 data in raw', () => {
    const o = toObservation(record(3, { orderId: 'x' }), 'shardId-1', 'orders-in', undefined, 0)
    expect(o).toMatchObject({
      key: 'shardId-1:3',
      body: { orderId: 'x' },
      meta: { stream: 'orders-in', shardId: 'shardId-1', sequenceNumber: '3', partitionKey: 'pk' },
      at: { ms: Date.UTC(2026, 11, 1, 0, 0, 3), clock: 'aws', precisionMs: 1 },
      raw: { data: Buffer.from('{"orderId":"x"}').toString('base64') },
    })
    expect(JSON.parse(JSON.stringify(o))).toEqual(o)
  })
})
