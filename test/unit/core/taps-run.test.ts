import { describe, expect, it } from 'vitest'
import { defineRef, type LookupAdapter, type LookupResult } from '../../../src/core/adapters'
import { defineFixture } from '../../../src/core/cleanup/fixture'
import {
  DyeAssertionError,
  DyeConfigError,
  DyeTapError,
  DyeTimeoutError,
} from '../../../src/core/errors'
import { defineFlow } from '../../../src/core/flow'
import { executeRun, type RunInit } from '../../../src/core/run/run'
import type { TapHost } from '../../../src/core/taps/host'
import { formatRun } from '../../../src/core/trace/format'
import { FakeClock } from '../../helpers/fake-clock'
import { fakeHost, fakeTap, tapRef } from '../../helpers/fake-tap'

const init = (clock: FakeClock, taps: TapHost | undefined, extra: Partial<RunInit> = {}) =>
  ({
    name: 'taps',
    owner: 'tester',
    clock,
    ...(taps ? { taps } : {}),
    ...extra,
  }) as RunInit

const thing = defineFixture('thing', { create: async () => ({ id: 1 }), delete: async () => {} })

const failure = async (promise: Promise<unknown>) =>
  (await promise.catch((e: unknown) => e)) as Error

describe('reach on a tap', () => {
  it('opens flow taps before the body, and returns what the tap saw', async () => {
    const clock = new FakeClock()
    const host = fakeHost(clock)
    const tap = fakeTap(clock)
    const flow = defineFlow('orders', {
      checkpoints: { reserved: tapRef(tap.adapter, 'inventory-events') },
    })
    const result = await clock.drive(
      executeRun(init(clock, host, { flow }), async (run) => {
        expect(tap.calls.open).toBe(1)
        tap.later(500, { orderId: run.dye, type: 'StockReserved' })
        return { seen: await run.reach('reserved'), dye: run.dye }
      }),
    )
    expect(result.value.seen).toMatchObject({
      checkpoint: 'reserved',
      body: { orderId: result.value.dye, type: 'StockReserved' },
      duplicates: 0,
      at: { clock: 'aws', precisionMs: 1 },
    })
    expect(result.trace.get('reserved')).toMatchObject({
      kind: 'reach',
      label: 'sns inventory-events',
      status: 'ok',
      detail: { matched: 1 },
    })
    expect(tap.calls.include).toEqual(['all', 'all'])
    expect(host.activeRuns).toBe(0)
  })

  it('waits for new taps to cover the run before the body starts', async () => {
    const clock = new FakeClock()
    const t0 = clock.now()
    const host = fakeHost(clock)
    const tap = fakeTap(clock, { coversFrom: t0 + 10_000 })
    const flow = defineFlow('orders', { checkpoints: { reserved: tapRef(tap.adapter, 'events') } })
    const result = await clock.drive(
      executeRun(init(clock, host, { flow }), () => clock.now() - t0),
    )
    expect(result.value).toBe(10_000)
    expect(result.trace.get('taps')).toMatchObject({ kind: 'tap', detail: { waitedMs: 10_000 } })
    expect(formatRun(result.report)).toMatch(/taps +warm up sns events +live after 10s/)
  })

  it('counts distinct observations, so a redelivery is a duplicate', async () => {
    const clock = new FakeClock()
    const tap = fakeTap(clock)
    const ref = tapRef(tap.adapter, 'events')
    const { value } = await clock.drive(
      executeRun(init(clock, fakeHost(clock)), async (run) => {
        tap.later(100, { orderId: run.dye, n: 1 }, { key: 'a' })
        tap.later(200, { orderId: run.dye, n: 1 }, { key: 'a' })
        tap.later(300, { orderId: run.dye, n: 2 }, { key: 'b' })
        return run.reach(ref, { count: 2 })
      }),
    )
    expect(value.map((o) => (o.body as { n: number }).n)).toEqual([1, 2])
  })

  it('keeps waiting past messages that fail match, and accepts function matchers', async () => {
    const clock = new FakeClock()
    const tap = fakeTap(clock)
    const ref = tapRef(tap.adapter, 'events', '$.body.orderId', {
      match: { body: { type: 'StockReserved' } },
    })
    const { value } = await clock.drive(
      executeRun(init(clock, fakeHost(clock)), async (run) => {
        tap.later(100, { orderId: run.dye, type: 'StockReleased' })
        tap.later(200, { orderId: run.dye, type: 'StockReserved', qty: 2 })
        const byPattern = await run.reach(ref)
        const byFunction = await run.reach(ref, {
          match: (o) => (o.body as { qty?: number }).qty === 2,
        })
        return [byPattern.body, byFunction.body]
      }),
    )
    expect(value).toEqual([
      expect.objectContaining({ type: 'StockReserved' }),
      expect.objectContaining({ qty: 2 }),
    ])
  })

  it('matches a value from an earlier step, even one that arrived before it was asked for', async () => {
    const clock = new FakeClock()
    const tap = fakeTap(clock)
    const ref = tapRef(tap.adapter, 'events')
    const { value } = await clock.drive(
      executeRun(init(clock, fakeHost(clock)), async (run) => {
        await run.tap(ref)
        tap.publish({ reservationId: 'r-9' })
        return run.reach(ref, { correlate: '$.body.reservationId', equals: 'r-9' })
      }),
    )
    expect(value.body).toEqual({ reservationId: 'r-9' })
  })

  it("refuses a tap that didn't cover the run's first fixture or put", async () => {
    const clock = new FakeClock()
    const tap = fakeTap(clock)
    const ref = tapRef(tap.adapter, 'events')
    const error = await failure(
      clock.drive(
        executeRun(init(clock, fakeHost(clock)), async (run) => {
          await run.fixture(thing)
          tap.setCoversFrom(clock.now() + 10_000)
          await run.reach(ref)
        }),
      ),
    )
    expect(error).toBeInstanceOf(DyeTapError)
    expect(error.message).toContain(
      "The tap on sns events only sees messages from +10s, but this run's first fixture or put was at +0ms",
    )
    expect(error.message).toContain('call await run.tap(checkpoint) before the fixture or put')
  })

  it('works when the tap is opened with run.tap before the run acts', async () => {
    const clock = new FakeClock()
    const t0 = clock.now()
    const tap = fakeTap(clock, { coversFrom: t0 + 10_000 })
    const ref = tapRef(tap.adapter, 'events')
    const { value, trace } = await clock.drive(
      executeRun(init(clock, fakeHost(clock)), async (run) => {
        await run.tap(ref)
        await run.fixture(thing)
        tap.later(100, { orderId: run.dye })
        return (await run.reach(ref)).at.ms - t0
      }),
    )
    expect(value).toBe(10_100)
    expect(trace.get('taps')).toMatchObject({ status: 'ok', detail: { waitedMs: 10_000 } })
  })

  it('explains a timeout: messages seen, near misses, the dye elsewhere', async () => {
    const clock = new FakeClock()
    const tap = fakeTap(clock)
    const ref = tapRef(tap.adapter, 'events', '$.body.orderId', {
      match: { body: { type: 'StockReserved' } },
    })
    const error = await failure(
      clock.drive(
        executeRun(init(clock, fakeHost(clock)), async (run) => {
          tap.later(100, { orderId: run.dye, type: 'StockReleased' })
          tap.later(200, { order: { id: run.dye } })
          tap.later(300, { orderId: 'someone-else' })
          await run.reach(ref, { within: '2s' })
        }),
      ),
    )
    expect(error).toBeInstanceOf(DyeTimeoutError)
    expect(error.message.split('\n').slice(0, 4)).toEqual([
      'reach "events" not reached within 2s',
      'tap live 1h · 3 messages seen · 1 matched $.body.orderId',
      'near miss: 1 message matched $.body.orderId but not `match`: body.type: expected "StockReserved", got "StockReleased"',
      'near miss: dye found at $.body.order.id in 1 message, check `correlate`',
    ])
    expect(error.message).toContain('stuck at events')
  })

  it('says when a tap saw nothing, and when reads were throttled', async () => {
    const clock = new FakeClock()
    const tap = fakeTap(clock, { service: 'kinesis' })
    tap.stats.throttles = 3
    const error = await failure(
      clock.drive(
        executeRun(init(clock, fakeHost(clock)), (run) =>
          run.reach(tapRef(tap.adapter, 'orders-in'), { within: '1s', count: 2 }),
        ),
      ),
    )
    expect(error.message).toContain('tap live 1h · 0 messages seen · 0 matched $.body.orderId')
    expect(error.message).toContain(
      "silent tap: no messages during the window; the source was idle, or the tap isn't receiving",
    )
    expect(error.message).toContain(
      'throttled: 3 reads refused, which may also be slowing the system under test',
    )
  })

  it('passes the shard hint, from the options or the checkpoint', async () => {
    const clock = new FakeClock()
    const tap = fakeTap(clock, { service: 'kinesis' })
    const hinted = tapRef(tap.adapter, 'orders-in', '$.body.orderId', {
      partitionKey: ({ dye }) => dye,
    })
    const { value: dye } = await clock.drive(
      executeRun(init(clock, fakeHost(clock)), async (run) => {
        tap.later(100, { orderId: run.dye })
        await run.reach(hinted)
        await run.reach(tapRef(tap.adapter, 'orders-in'), { partitionKey: 'k1' })
        return run.dye
      }),
    )
    expect(tap.calls.include).toEqual([{ partitionKey: dye }, { partitionKey: 'k1' }])
  })

  it('refuses lookup options, a non-dye value with the dye-prefix filter, and a missing host', async () => {
    const clock = new FakeClock()
    const tap = fakeTap(clock)
    const ref = tapRef(tap.adapter, 'events')
    const run = (
      fn: Parameters<typeof executeRun>[1],
      taps: TapHost | undefined = fakeHost(clock),
    ) => failure(clock.drive(executeRun(init(clock, taps), fn)))
    expect((await run((r) => r.reach(ref, { key: 'k' }))).message).toContain(
      'key and interval are for lookups',
    )
    const filtered = tapRef(tap.adapter, 'events', '$.body.orderId', { filter: 'dye-prefix' })
    const prefix = await run((r) => r.reach(filtered, { equals: 'abc' }))
    expect(prefix).toBeInstanceOf(DyeConfigError)
    expect(prefix.message).toContain("uses filter: 'dye-prefix'")
    const noHost = await failure(
      clock.drive(executeRun(init(clock, undefined), (r) => r.reach(ref))),
    )
    expect(noHost.message).toContain('sns checkpoints need a tap host')
  })
})

describe('never', () => {
  it('passes when nothing matching arrives, and says so in the trace', async () => {
    const clock = new FakeClock()
    const tap = fakeTap(clock)
    const ref = tapRef(tap.adapter, 'alerts')
    const result = await clock.drive(
      executeRun(init(clock, fakeHost(clock)), async (run) => {
        tap.later(100, { orderId: 'someone-else' })
        await run.never(ref, { within: '2s' })
      }),
    )
    expect(result.trace.get('alerts')).toMatchObject({ kind: 'never', status: 'ok' })
    expect(formatRun(result.report)).toMatch(/alerts +sns alerts +not seen within 2s/)
  })

  it('fails as soon as a match arrives', async () => {
    const clock = new FakeClock()
    const tap = fakeTap(clock)
    const t0 = clock.now()
    const error = await failure(
      clock.drive(
        executeRun(init(clock, fakeHost(clock)), async (run) => {
          tap.later(500, { orderId: run.dye, level: 'high' })
          await run.never(tapRef(tap.adapter, 'alerts'), { within: '5s' })
        }),
      ),
    )
    expect(error).toBeInstanceOf(DyeAssertionError)
    expect(error.message).toMatch(/^never "alerts" seen at \+500ms: \{"orderId":"dye-/)
    expect(clock.now() - t0).toBe(500)
  })

  it("is inconclusive when the tap didn't cover the run, or failed to read", async () => {
    const clock = new FakeClock()
    const late = fakeTap(clock)
    const notCovered = await failure(
      clock.drive(
        executeRun(init(clock, fakeHost(clock)), async (run) => {
          await run.fixture(thing)
          late.setCoversFrom(clock.now() + 10_000)
          await run.never(tapRef(late.adapter, 'alerts'), { within: '1s' })
        }),
      ),
    )
    expect(notCovered).toBeInstanceOf(DyeTapError)
    expect(notCovered.message).toMatch(/^never "alerts" is inconclusive: The tap on sns alerts/)

    const broken = fakeTap(clock)
    const failed = await failure(
      clock.drive(
        executeRun(init(clock, fakeHost(clock)), async (run) => {
          void clock.sleep(200).then(() => {
            broken.stats.errors = 1
            broken.stats.lastError = 'AccessDenied'
            broken.stats.lastErrorAt = clock.now()
          })
          await run.never(tapRef(broken.adapter, 'alerts'), { within: '1s' })
        }),
      ),
    )
    expect(failed.message).toContain(
      'never "alerts" is inconclusive: the tap on sns alerts failed to read during the window (AccessDenied).',
    )
  })

  it('needs within', async () => {
    const clock = new FakeClock()
    const tap = fakeTap(clock)
    const error = await failure(
      clock.drive(
        executeRun(init(clock, fakeHost(clock)), (run) =>
          run.never(tapRef(tap.adapter, 'alerts'), {} as never),
        ),
      ),
    )
    expect(error.message).toContain('never needs within')
  })

  it('polls a lookup for the whole window', async () => {
    const clock = new FakeClock()
    let calls = 0
    let answer: LookupResult = { found: false, state: 'no item' }
    const adapter: LookupAdapter = {
      service: 'fake',
      scheme: 'fake',
      resolve: async (_ctx, name) => ({
        service: 'fake',
        name,
        target: name,
        account: '',
        region: '',
        fifo: false,
      }),
      async lookup() {
        calls++
        return answer
      },
    }
    const ref = defineRef({
      service: 'fake',
      name: 'orders',
      adapter,
      checkpoint: { kind: 'lookup' as const, adapter, key: { id: 'x' }, options: {} },
    })
    await clock.drive(
      executeRun(init(clock, undefined), (run) =>
        run.never(ref, { within: '2s', interval: '500ms' }),
      ),
    )
    expect(calls).toBe(5)
    answer = { found: true, observation: { body: { id: 'x' }, attributes: {}, meta: {}, raw: {} } }
    const error = await failure(
      clock.drive(executeRun(init(clock, undefined), (run) => run.never(ref, { within: '2s' }))),
    )
    expect(error).toBeInstanceOf(DyeAssertionError)
    expect(error.message).toMatch(/^never "orders" found: \{"id":"x"\}\n/)
  })
})

describe('run.tap', () => {
  it('refuses lookups, which need nothing opened', async () => {
    const clock = new FakeClock()
    const adapter = { service: 'fake', scheme: 'fake' } as LookupAdapter
    const ref = defineRef({
      service: 'fake',
      name: 'orders',
      adapter,
      checkpoint: { kind: 'lookup' as const, adapter, key: 'k', options: {} },
    })
    const error = await failure(
      clock.drive(executeRun(init(clock, fakeHost(clock)), (run) => run.tap(ref))),
    )
    expect(error.message).toContain('run.tap opens taps, and orders is a fake lookup')
  })
})
