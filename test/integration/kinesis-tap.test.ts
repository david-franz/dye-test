// M3 step 3 against LocalStack: Kinesis taps read the stream from the run's window, by shard.

import { UpdateShardCountCommand, waitUntilStreamExists } from '@aws-sdk/client-kinesis'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { kinesis } from '../../src/aws/index'
import { clearConfigCache } from '../../src/core/config/load'
import { defineFlow, dye } from '../../src/index'
import { recordAwsCommands } from '../helpers/aws-recorder'
import { endpoint, localstackResources, plain, REGION } from '../helpers/localstack'
import { configSource, makeTempDir, type TempDir } from '../helpers/temp'

const res = localstackResources('kintap')
let dir: TempDir
let orders: string
let hinted: string
let resharded: string

beforeAll(async () => {
  ;[orders, hinted, resharded] = await Promise.all([
    res.stream('orders', 2).then((s) => s.name),
    res.stream('hinted', 2).then((s) => s.name),
    res.stream('resharded', 1).then((s) => s.name),
  ])
  dir = await makeTempDir()
  clearConfigCache()
  const config = {
    environments: { local: { region: REGION, localstack: { endpoint } } },
    defaultEnvironment: 'local',
    allowedAccounts: [],
    taps: { kinesisPollInterval: '200ms' },
  }
  vi.stubEnv('DYE_CONFIG', await dir.write('dye.config.ts', configSource(config)))
  vi.stubEnv('DYE_ENV', '')
  vi.stubEnv('DYE_CACHE_DIR', dir.path)
}, 120_000)

afterAll(async () => {
  vi.unstubAllEnvs()
  await dir.remove()
  await res.destroy()
})

describe('reach on a Kinesis stream', () => {
  it('sees a record on any shard, with its arrival time', async () => {
    const flow = defineFlow('orders', {
      sources: { ordersIn: kinesis.stream(orders) },
      checkpoints: { arrived: kinesis.stream(orders, { correlate: '$.body.orderId' }) },
    })
    const { value } = await dye.run(flow, async (run) => {
      const put = await run.put('ordersIn', { orderId: run.dye, qty: 1 })
      const seen = await run.reach('arrived')
      return { put, seen }
    })
    expect(value.seen.body).toEqual(expect.objectContaining({ qty: 1 }))
    expect(value.seen.meta).toMatchObject({
      shardId: value.put.meta.shardId,
      sequenceNumber: value.put.meta.sequenceNumber,
    })
    expect(value.seen.at).toEqual(value.put.at)
  })

  it('finds a record put before the tap opened, since taps read from the past', async () => {
    const { value } = await dye.run(async (run) => {
      await run.put(kinesis.stream(orders), { orderId: run.dye })
      await new Promise((resolve) => setTimeout(resolve, 300))
      return run.reach(kinesis.stream(orders, { correlate: '$.body.orderId' }))
    })
    expect(value.at.clock).toBe('aws')
  })

  it('waits for several distinct records', async () => {
    const { value } = await dye.run(async (run) => {
      await run.put(kinesis.stream(orders), { orderId: run.dye, n: 1 })
      await run.put(kinesis.stream(orders), { orderId: run.dye, n: 2 })
      return run.reach(kinesis.stream(orders, { correlate: '$.body.orderId' }), { count: 2 })
    })
    expect(value.map((o) => (o.body as { n: number }).n).sort()).toEqual([1, 2])
  })

  it('reads only the shard the partition key maps to', async () => {
    const recorder = recordAwsCommands()
    await dye.run(async (run) => {
      await run.put(kinesis.stream(hinted), { orderId: run.dye })
      await run.reach(
        kinesis.stream(hinted, { correlate: '$.body.orderId', partitionKey: ({ dye }) => dye }),
      )
    })
    recorder.stop()
    const iterators = recorder.events.filter(
      (e) =>
        e.command === 'GetShardIterator' &&
        e.input.StreamName === hinted &&
        e.input.ShardIteratorType === 'AT_TIMESTAMP',
    )
    expect(iterators).toHaveLength(1)
  })

  it('follows the stream through resharding', async () => {
    const checkpoint = kinesis.stream(resharded, { correlate: '$.body.orderId' })
    await dye.run(async (run) => {
      await run.put(kinesis.stream(resharded), { orderId: run.uid('before') })
      await run.reach(checkpoint, { equals: run.dyes.before })
      await plain.kinesis.send(
        new UpdateShardCountCommand({
          StreamName: resharded,
          TargetShardCount: 2,
          ScalingType: 'UNIFORM_SCALING',
        }),
      )
      await waitUntilStreamExists(
        { client: plain.kinesis, maxWaitTime: 60, minDelay: 1 },
        { StreamName: resharded },
      )
      await run.put(kinesis.stream(resharded), { orderId: run.dye })
      await run.reach(checkpoint, { within: '20s' })
    })
  }, 90_000)
})
