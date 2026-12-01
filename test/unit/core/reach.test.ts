import { describe, expect, it } from 'vitest'
import {
  type CheckpointOptions,
  defineRef,
  type LookupAdapter,
  type LookupQuery,
  type LookupResult,
} from '../../../src/core/adapters'
import { DyeConfigError, DyeTimeoutError } from '../../../src/core/errors'
import { defineFlow } from '../../../src/core/flow'
import { executeRun, type RunInit } from '../../../src/core/run/run'
import type { Timestamp } from '../../../src/core/trace/trace'
import { FakeClock } from '../../helpers/fake-clock'

type Answer = LookupResult | Error

/** A lookup adapter that gives the answers in order, repeating the last, recording when it was asked. */
function fakeLookup(answers: Answer[], clock: FakeClock) {
  const calls: { at: number; query: LookupQuery }[] = []
  const adapter: LookupAdapter = {
    service: 'fake',
    scheme: 'fake',
    async resolve(ctx, name) {
      return { service: 'fake', name, target: name, account: ctx.account, region: '', fifo: false }
    },
    async lookup(_ctx, _target, query) {
      calls.push({ at: clock.now(), query })
      const answer = answers[Math.min(calls.length - 1, answers.length - 1)]
      if (answer instanceof Error) throw answer
      return answer as LookupResult
    },
  }
  return { adapter, calls }
}

const found = (body: unknown, at?: Timestamp): LookupResult => ({
  found: true,
  observation: {
    body,
    attributes: {},
    meta: { table: 'orders' },
    raw: body,
    ...(at ? { at } : {}),
  },
})
const missing: LookupResult = { found: false, state: 'no item with key {"orderId":"x"}' }

const checkpoint = (
  adapter: LookupAdapter,
  options: CheckpointOptions & { timestampFrom?: string } = {},
  key: unknown = ({ dye }: { dye: string }) => ({ orderId: dye }),
) =>
  defineRef({
    service: 'fake',
    name: 'orders',
    adapter,
    checkpoint: { kind: 'lookup' as const, adapter, key, options },
  })

const init = (clock: FakeClock, overrides: Partial<RunInit> = {}): RunInit => ({
  name: 'lookups',
  owner: 'tester',
  clock,
  ...overrides,
})

describe('run.reach on a lookup', () => {
  it('polls until the item is there, and returns what it found', async () => {
    const clock = new FakeClock()
    const t0 = clock.now()
    const { adapter, calls } = fakeLookup([missing, missing, found({ status: 'STORED' })], clock)
    const result = await clock.drive(
      executeRun(init(clock), async (run) => ({
        observation: await run.reach(checkpoint(adapter)),
        dye: run.dye,
      })),
    )
    const { observation, dye } = result.value
    // The lookup backoff: 250 ms, then ×1.5.
    expect(calls.map((c) => c.at - t0)).toEqual([0, 250, 625])
    expect(calls[0]?.query).toEqual({ key: { orderId: dye }, withBody: false })
    expect(observation).toMatchObject({
      checkpoint: 'orders',
      body: { status: 'STORED' },
      duplicates: 0,
      at: { ms: t0 + 625, clock: 'local', precisionMs: 375, source: 'observed' },
    })
    expect(result.trace.get('orders')).toMatchObject({
      kind: 'reach',
      label: 'fake orders',
      status: 'ok',
      detail: { attempts: 3 },
    })
  })

  it('polls at a fixed interval when one is set', async () => {
    const clock = new FakeClock()
    const t0 = clock.now()
    const { adapter, calls } = fakeLookup([missing, missing, found({})], clock)
    await clock.drive(
      executeRun(init(clock), (run) => run.reach(checkpoint(adapter), { interval: '1s' })),
    )
    expect(calls.map((c) => c.at - t0)).toEqual([0, 1000, 2000])
  })

  it("keeps the adapter's own time, and the flow's after", async () => {
    const clock = new FakeClock()
    const written: Timestamp = {
      ms: clock.now() - 50,
      clock: 'aws',
      precisionMs: 1000,
      source: 's3 LastModified',
    }
    const { adapter } = fakeLookup([found({}, written)], clock)
    const source = defineRef({
      service: 'fake',
      name: 'in',
      adapter: { ...adapter, put: async () => ({ meta: {} }) },
      source: { ...adapter, put: async () => ({ meta: {} }) },
    })
    const flow = defineFlow('f', {
      sources: { ordersIn: source },
      checkpoints: { stored: checkpoint(adapter, { after: 'ordersIn' }) },
    })
    const result = await clock.drive(
      executeRun(init(clock, { flow }), (run) => run.reach('stored')),
    )
    expect(result.value.at).toEqual(written)
    expect(result.trace.get('stored')?.after).toBe('ordersIn')
  })

  it('matches on what it finds, fetching the body only when match needs it', async () => {
    const clock = new FakeClock()
    const { adapter, calls } = fakeLookup(
      [found({ status: 'PENDING' }), found({ status: 'STORED' })],
      clock,
    )
    const result = await clock.drive(
      executeRun(init(clock), (run) =>
        run.reach(checkpoint(adapter), { match: { body: { status: 'STORED' } } }),
      ),
    )
    expect(result.value.body).toEqual({ status: 'STORED' })
    expect(calls.map((c) => c.query.withBody)).toEqual([true, true])

    const fn = fakeLookup([found({ n: 1 }), found({ n: 2 })], clock)
    const byFunction = await clock.drive(
      executeRun(init(clock), (run) =>
        run.reach(checkpoint(fn.adapter, { match: (o) => (o.body as { n: number }).n === 2 })),
      ),
    )
    expect(byFunction.value.body).toEqual({ n: 2 })
    expect(fn.calls[0]?.query.withBody).toBe(true)

    const meta = fakeLookup([found({})], clock)
    await clock.drive(
      executeRun(init(clock), (run) =>
        run.reach(checkpoint(meta.adapter), { match: { meta: { table: 'orders' } } }),
      ),
    )
    expect(meta.calls[0]?.query.withBody).toBe(false)
  })

  it('takes the key from the options over the checkpoint', async () => {
    const clock = new FakeClock()
    const { adapter, calls } = fakeLookup([found({})], clock)
    await clock.drive(
      executeRun(init(clock), (run) =>
        run.reach(checkpoint(adapter), { key: { orderId: 'given' } }),
      ),
    )
    expect(calls[0]?.query.key).toEqual({ orderId: 'given' })
  })

  it('times out saying what it last saw, and where the run got stuck', async () => {
    const clock = new FakeClock()
    const { adapter } = fakeLookup([missing, found({ status: 'PENDING' })], clock)
    const error = (await clock
      .drive(
        executeRun(init(clock), (run) =>
          run.reach(checkpoint(adapter), { within: '2s', match: { body: { status: 'STORED' } } }),
        ),
      )
      .catch((e: unknown) => e)) as Error
    expect(error).toBeInstanceOf(DyeTimeoutError)
    expect(error.message).toMatch(/^reach "orders" not reached within 2s \(\d+ tries\)\n/)
    expect(error.message).toContain(
      'last state: found, but body.status: expected "STORED", got "PENDING"',
    )
    expect(error.message).toContain('stuck at orders')
  })

  it('stops at once on a configuration error, and retries other errors', async () => {
    const clock = new FakeClock()
    const denied = fakeLookup([new DyeConfigError('dynamodb:GetItem was denied')], clock)
    await expect(
      clock.drive(executeRun(init(clock), (run) => run.reach(checkpoint(denied.adapter)))),
    ).rejects.toThrow('dynamodb:GetItem was denied')
    expect(denied.calls).toHaveLength(1)

    const flaky = fakeLookup([new Error('socket hang up'), missing], clock)
    const error = (await clock
      .drive(
        executeRun(init(clock), (run) => run.reach(checkpoint(flaky.adapter), { within: '1s' })),
      )
      .catch((e: unknown) => e)) as Error
    expect(flaky.calls.length).toBeGreaterThan(1)
    expect(error.message).toContain('last state: no item with key {"orderId":"x"}')
  })

  it('refuses tap-only options', async () => {
    const clock = new FakeClock()
    const { adapter } = fakeLookup([found({})], clock)
    await expect(
      clock.drive(executeRun(init(clock), (run) => run.reach(checkpoint(adapter), { count: 2 }))),
    ).rejects.toThrow('count is for taps')
    await expect(
      clock.drive(
        executeRun(init(clock), (run) =>
          run.reach(checkpoint(adapter), { correlate: '$.body.id' }),
        ),
      ),
    ).rejects.toThrow('correlate and equals are for taps')
    await expect(
      clock.drive(
        executeRun(init(clock), (run) => run.reach(checkpoint(adapter), { partitionKey: 'k' })),
      ),
    ).rejects.toThrow('partitionKey is for Kinesis taps')
  })

  it('returns an array when count is given', async () => {
    const clock = new FakeClock()
    const { adapter } = fakeLookup([found({ a: 1 })], clock)
    const result = await clock.drive(
      executeRun(init(clock), (run) => run.reach(checkpoint(adapter), { count: 1 })),
    )
    expect(result.value).toHaveLength(1)
  })
})
