import { existsSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { DyeConfigError, DyeGuardError } from '../../../src/core/errors'
import { createLogger } from '../../../src/core/log'
import {
  type Broker,
  BrokerClient,
  brokerAddress,
  startBroker,
} from '../../../src/core/taps/broker'
import { TapHost } from '../../../src/core/taps/host'
import { TapRouter } from '../../../src/core/taps/router'
import type { TapSpec } from '../../../src/core/taps/types'
import { systemClock } from '../../../src/core/time/clock'
import { FakeClock } from '../../helpers/fake-clock'
import { fakeTap, hostContext } from '../../helpers/fake-tap'

const spec = (name: string, options: TapSpec['options'] = {}): TapSpec => ({
  service: 'sns',
  target: {
    service: 'sns',
    name,
    target: name,
    arn: `arn:aws:sns:us-east-1:111111111111:${name}`,
    account: '111111111111',
    region: 'us-east-1',
    fifo: false,
  },
  options,
})

function realHost() {
  return new TapHost({
    context: { ...hostContext(new FakeClock()), clock: systemClock },
    claim: async () => ({ slot: 0, release: async () => {} }),
    clock: systemClock,
  })
}

const brokers: Broker[] = []
afterEach(async () => {
  for (const broker of brokers.splice(0)) await broker.close()
})

async function serve(guarded: string[] = []) {
  const host = realHost()
  const tap = fakeTap(new FakeClock())
  const broker = await startBroker({
    host,
    adapters: { sns: tap.adapter },
    guard: (arn) => {
      guarded.push(arn)
      if (arn.includes(':999999999999:')) throw new DyeGuardError(`${arn} isn't allowed`)
    },
    environment: 'local',
    account: '000000000000',
  })
  brokers.push(broker)
  return { host, tap, broker, client: new BrokerClient(broker.address) }
}

describe('the broker', () => {
  it('serves a tap host to workers over its socket', async () => {
    const guarded: string[] = []
    const { tap, broker, client } = await serve(guarded)
    expect(await client.health()).toEqual({ environment: 'local', account: '000000000000' })
    const info = await client.open(tap.adapter, spec('events'))
    expect(info).toMatchObject({ label: 'sns events' })
    expect(guarded).toEqual(['arn:aws:sns:us-east-1:111111111111:events'])
    await client.begin({ runId: 'r', startedAt: Date.now() })
    setTimeout(() => tap.publish({ orderId: 'dye-1' }), 20)
    const result = await client.wait({
      runId: 'r',
      tapId: info.tapId,
      path: '$.body.orderId',
      value: 'dye-1',
      afterSeq: 0,
      windowStart: 0,
      deadline: Date.now() + 5_000,
    })
    expect(result.items.map((i) => i.observation.body)).toEqual([{ orderId: 'dye-1' }])
    const diagnosis = await client.diagnose({
      tapId: info.tapId,
      path: '$.body.orderId',
      value: 'dye-1',
      windowStart: 0,
      dyes: ['dye-1'],
    })
    expect(diagnosis.correlated).toBe(1)
    await client.end('r')
    await client.close()
    const socket = broker.address.socket
    expect(existsSync(socket)).toBe(true)
    await broker.close()
    brokers.length = 0
    expect(existsSync(socket)).toBe(false)
  })

  it('sends errors back as the same kind of dye-test error', async () => {
    const { tap, client } = await serve()
    const denied = await client
      .open(tap.adapter, {
        ...spec('x'),
        target: { ...spec('x').target, arn: 'arn:aws:sns:us-east-1:999999999999:x' },
      })
      .catch((e: unknown) => e)
    expect(denied).toBeInstanceOf(DyeGuardError)
    const unknown = await client
      .open(tap.adapter, { ...spec('x'), service: 'kafka' })
      .catch((e: unknown) => e)
    expect(unknown).toBeInstanceOf(DyeConfigError)
    expect((unknown as Error).message).toBe('The broker has no tap adapter for kafka.')
    await client.close()
  })

  it('refuses a request without its token, and stops a wait when the worker gives up', async () => {
    const { tap, broker, client } = await serve()
    const stranger = new BrokerClient({ ...broker.address, token: 'nope' })
    await expect(stranger.health()).rejects.toThrow('wrong broker token')
    const info = await client.open(tap.adapter, spec('events'))
    await client.begin({ runId: 'r', startedAt: Date.now() })
    const abort = new AbortController()
    const waiting = client.wait(
      {
        runId: 'r',
        tapId: info.tapId,
        path: '$.body.orderId',
        value: 'x',
        afterSeq: 0,
        windowStart: 0,
        deadline: Date.now() + 60_000,
      },
      abort.signal,
    )
    setTimeout(() => abort.abort(new Error('run timed out')), 20)
    await expect(waiting).rejects.toThrow('run timed out')
    await client.close()
    await stranger.close()
  })

  it('reads its address from DYE_TEST_BROKER', () => {
    expect(brokerAddress({})).toBeUndefined()
    expect(brokerAddress({ DYE_TEST_BROKER: 'nope' })).toBeUndefined()
    expect(
      brokerAddress({
        DYE_TEST_BROKER: '{"socket":"/s","token":"t","environment":"e","account":"1"}',
      }),
    ).toEqual({ socket: '/s', token: 't', environment: 'e', account: '1' })
  })
})

describe('the tap router', () => {
  it('uses the broker, but keeps function decodes in this process', async () => {
    const { tap, client } = await serve()
    const local = realHost()
    const router = new TapRouter({
      broker: client,
      local: () => local,
      log: createLogger('silent'),
    })
    const shared = await router.open(tap.adapter, spec('events'))
    const own = await router.open(tap.adapter, spec('events', { decode: () => 'x' }))
    expect(shared.tapId).toMatch(/^b:/)
    expect(own.tapId).toMatch(/^l:/)
    expect((await router.info(shared.tapId)).tapId).toBe(shared.tapId)
    await router.close()
  })

  it("falls back to its own host when the broker can't be reached, and says so", async () => {
    const warnings: string[] = []
    const local = realHost()
    const tap = fakeTap(new FakeClock())
    const router = new TapRouter({
      broker: new BrokerClient({
        socket: '/nonexistent/dye.sock',
        token: 't',
        environment: 'e',
        account: '1',
      }),
      local: () => local,
      log: createLogger('warn', (line) => warnings.push(line)),
    })
    await router.begin({ runId: 'r', startedAt: Date.now() })
    const info = await router.open(tap.adapter, spec('events'))
    expect(info.tapId).toMatch(/^l:/)
    expect(local.activeRuns).toBe(1)
    expect(warnings).toEqual([
      expect.stringMatching(
        /^dye: warning: the tap broker can't be reached .*, so this process hosts its own taps$/,
      ),
    ])
    await router.close()
  })
})
