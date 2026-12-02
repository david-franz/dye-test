import { describe, expect, it } from 'vitest'
import { DyeTapError } from '../../../src/core/errors'
import { TapHost } from '../../../src/core/taps/host'
import type { TapSpec } from '../../../src/core/taps/types'
import { FakeClock } from '../../helpers/fake-clock'
import { fakeHost, fakeTap, hostContext } from '../../helpers/fake-tap'

const target = (name: string) => ({
  service: 'sns',
  name,
  target: name,
  arn: `arn:aws:sns:us-east-1:111111111111:${name}`,
  account: '111111111111',
  region: 'us-east-1',
  fifo: false,
})
const spec = (name: string, options: TapSpec['options'] = {}): TapSpec => ({
  service: 'sns',
  target: target(name),
  options,
})

describe('TapHost', () => {
  it('shares one tap per identity, even when opened concurrently', async () => {
    const clock = new FakeClock()
    const host = fakeHost(clock)
    const tap = fakeTap(clock)
    const [a, b] = await Promise.all([
      host.open(tap.adapter, spec('events')),
      host.open(tap.adapter, spec('events')),
    ])
    expect(a.tapId).toBe(b.tapId)
    expect(a.label).toBe('sns events')
    expect(tap.calls.open).toBe(1)
    expect((await host.open(tap.adapter, spec('events', { filter: 'dye-prefix' }))).tapId).not.toBe(
      a.tapId,
    )
    const decode = () => 'x'
    const d1 = await host.open(tap.adapter, spec('events', { decode }))
    const d2 = await host.open(tap.adapter, spec('events', { decode: () => 'y' }))
    expect(d1.tapId).not.toBe(d2.tapId)
    expect((await host.open(tap.adapter, spec('events', { decode }))).tapId).toBe(d1.tapId)
  })

  it('refuses a tap that creates resources where createTaps is off, and opens the rest (R9)', async () => {
    const clock = new FakeClock()
    const host = new TapHost({
      context: { ...hostContext(clock), createTaps: false },
      claim: async () => ({ slot: 0, release: async () => {} }),
      clock,
    })
    const creating = fakeTap(clock)
    const adapter = {
      ...creating.adapter,
      creates: 'a dyetest-* SQS queue subscribed to the topic',
    }
    const error = (await host.open(adapter, spec('events')).catch((e) => e)) as DyeTapError
    expect(error).toBeInstanceOf(DyeTapError)
    expect(error.message).toBe(
      'Watching sns events needs a dyetest-* SQS queue subscribed to the topic, and dye-test doesn\'t create anything in environment "dev" (createTaps is off).\nTo let dye-test create its own dyetest-* tap resources there, set createTaps: true on the environment.',
    )
    expect(creating.calls.open).toBe(0)
    // A reader that creates nothing, like Kinesis, still opens.
    const reader = fakeTap(clock, { service: 'kinesis' })
    expect((await host.open(reader.adapter, spec('orders'))).label).toBe('sns orders')
  })

  it('tells a tap the values runs wait for, when they change', async () => {
    const clock = new FakeClock()
    const host = fakeHost(clock)
    const tap = fakeTap(clock)
    const { tapId } = await host.open(tap.adapter, spec('events'))
    await host.begin({ runId: 'r1', startedAt: clock.now() })
    await host.begin({ runId: 'r2', startedAt: clock.now() })
    const wait = (runId: string, value: string) =>
      host.wait({
        runId,
        tapId,
        path: 'contains',
        value,
        afterSeq: 0,
        windowStart: 0,
        deadline: clock.now(),
      })
    await wait('r1', 'dye-a')
    await wait('r1', 'dye-a')
    await wait('r2', 'dye-b')
    await host.end('r1')
    await host.end('r2')
    expect(tap.calls.watched).toEqual([['dye-a'], ['dye-a', 'dye-b'], ['dye-b'], []])
  })

  it('turns an open failure into a DyeTapError, and tries again next time', async () => {
    const clock = new FakeClock()
    const host = fakeHost(clock)
    const tap = fakeTap(clock, { failOpen: new Error('AccessDenied') })
    const error = (await host.open(tap.adapter, spec('events')).catch((e) => e)) as Error
    expect(error).toBeInstanceOf(DyeTapError)
    expect(error.message).toBe("Couldn't open a tap on sns events: AccessDenied")
    await host.open(tap.adapter, spec('events')).catch(() => {})
    expect(tap.calls.open).toBe(2)
  })

  it('pauses readers while no run is active', async () => {
    const clock = new FakeClock()
    const host = fakeHost(clock)
    const tap = fakeTap(clock)
    await host.open(tap.adapter, spec('events'))
    expect(tap.calls.paused).toBe(1)
    await host.begin({ runId: 'r1', startedAt: clock.now() })
    await host.begin({ runId: 'r2', startedAt: clock.now() })
    expect(tap.calls.resumed).toBe(1)
    await host.end('r1')
    expect(tap.calls.paused).toBe(1)
    await host.end('r2')
    expect(tap.calls.paused).toBe(2)
  })

  it('starts windows from the earliest active run, less the lead', async () => {
    const clock = new FakeClock()
    const host = fakeHost(clock)
    const t0 = clock.now()
    expect(host.since()).toBe(t0 - 5_000)
    await host.begin({ runId: 'a', startedAt: t0 - 1_000 })
    await host.begin({ runId: 'b', startedAt: t0 })
    expect(host.since()).toBe(t0 - 6_000)
    await host.end('a')
    expect(host.since()).toBe(t0 - 5_000)
  })

  it('waits until a correlated observation arrives, or the deadline', async () => {
    const clock = new FakeClock()
    const host = fakeHost(clock)
    const tap = fakeTap(clock)
    const { tapId } = await host.open(tap.adapter, spec('events'))
    const t0 = clock.now()
    await host.begin({ runId: 'r', startedAt: t0 })
    const query = {
      runId: 'r',
      tapId,
      path: '$.body.orderId',
      value: 'dye-1',
      afterSeq: 0,
      windowStart: t0 - 5_000,
      deadline: t0 + 10_000,
    }
    tap.later(1_000, { orderId: 'other' })
    tap.later(2_000, { orderId: 'dye-1' })
    const first = await clock.drive(host.wait(query))
    expect(clock.now() - t0).toBe(2_000)
    expect(first.items.map((i) => i.observation.body)).toEqual([{ orderId: 'dye-1' }])
    const nothing = await clock.drive(host.wait({ ...query, afterSeq: first.cursor }))
    expect(nothing.items).toEqual([])
    expect(clock.now() - t0).toBe(10_000)
  })

  it('stops waiting when the run is aborted', async () => {
    const clock = new FakeClock()
    const host = fakeHost(clock)
    const tap = fakeTap(clock)
    const { tapId } = await host.open(tap.adapter, spec('events'))
    await host.begin({ runId: 'r', startedAt: clock.now() })
    const abort = new AbortController()
    const waiting = host.wait(
      {
        runId: 'r',
        tapId,
        path: '$.body.orderId',
        value: 'x',
        afterSeq: 0,
        windowStart: 0,
        deadline: clock.now() + 60_000,
      },
      abort.signal,
    )
    abort.abort(new Error('run timed out'))
    await expect(waiting).rejects.toThrow('run timed out')
  })

  it('diagnoses what it saw: messages, correlated ones, and the dye elsewhere', async () => {
    const clock = new FakeClock()
    const host = fakeHost(clock)
    const tap = fakeTap(clock)
    const { tapId } = await host.open(tap.adapter, spec('events'))
    await host.begin({ runId: 'r', startedAt: clock.now() })
    tap.publish({ order: { id: 'dye-1' } })
    tap.publish({ orderId: 'dye-1', type: 'StockReleased' })
    tap.publish({ orderId: 'someone-else' })
    await host.wait({
      runId: 'r',
      tapId,
      path: '$.body.orderId',
      value: 'dye-1',
      afterSeq: 0,
      windowStart: 0,
      deadline: 0,
    })
    const diagnosis = await host.diagnose({
      tapId,
      path: "$.body['orderId']",
      value: 'dye-1',
      windowStart: 0,
      dyes: ['dye-1'],
    })
    expect(diagnosis).toMatchObject({
      seen: 3,
      correlated: 1,
      elsewhere: [{ path: '$.body.order.id', count: 1 }],
      stats: { received: 3 },
    })
  })

  it('releases every tap on close', async () => {
    const clock = new FakeClock()
    const host = fakeHost(clock)
    const tap = fakeTap(clock)
    await host.open(tap.adapter, spec('a'))
    await host.open(tap.adapter, spec('b'))
    await host.close()
    expect(tap.calls.released).toBe(2)
    await expect(host.open(tap.adapter, spec('a'))).rejects.toThrow('The tap host is closed.')
  })
})
