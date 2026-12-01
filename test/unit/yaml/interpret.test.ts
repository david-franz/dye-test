// biome-ignore-all lint/suspicious/noTemplateCurlyInString: scenarios are full of literal ${…}.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { arnsIn } from '../../../src/aws/aws-step'
import {
  defineRef,
  type LookupAdapter,
  type PutInput,
  type SourceAdapter,
} from '../../../src/core/adapters'
import { defineFixture } from '../../../src/core/cleanup/fixture'
import { DyeAssertionError, DyeConfigError, DyeGuardError } from '../../../src/core/errors'
import { defineFlow } from '../../../src/core/flow'
import { createLogger } from '../../../src/core/log'
import { executeRun, type RunInit, reportOf } from '../../../src/core/run/run'
import { systemClock } from '../../../src/core/time/clock'
import type { HttpClient } from '../../../src/http/client'
import { type InterpretDeps, interpret } from '../../../src/yaml/interpret'
import { type LoadedScenario, parseScenario } from '../../../src/yaml/load'
import type { AnyRun } from '../../../src/yaml/steps'
import { FakeClock } from '../../helpers/fake-clock'
import { fakeHost, fakeTap, tapRef } from '../../helpers/fake-tap'
import { type StubServer, startStubServer } from '../../helpers/stub-server'
import { makeTempDir, type TempDir } from '../../helpers/temp'

let dir: TempDir
beforeEach(async () => {
  dir = await makeTempDir()
})
afterEach(async () => {
  await dir.remove()
})

let stub: StubServer
const stock = new Map<string, number>()
beforeAll(async () => {
  stub = await startStubServer({
    'POST /skus': (req) => {
      const id = `s${stock.size + 1}`
      stock.set(id, (req.json as { stock: number }).stock)
      return { status: 201, body: { id } }
    },
    'GET /skus/:id': (req) => ({ body: { stock: stock.get(req.params.id ?? '') } }),
    'DELETE /skus/:id': () => ({ status: 204 }),
    'GET /fail': () => ({ status: 500, body: 'down' }),
  })
})
afterAll(async () => {
  await stub.close()
})

/** A source that records what it's given. */
function fakeSource() {
  const puts: PutInput[] = []
  const adapter: SourceAdapter = {
    service: 'fake',
    scheme: 'fake',
    async resolve(ctx, name) {
      return { service: 'fake', name, target: name, account: ctx.account, region: '', fifo: false }
    },
    async put(_ctx, _target, input) {
      puts.push(input)
      return { meta: { messageId: `m${puts.length}` } }
    },
  }
  return { adapter, puts }
}

/** A lookup that finds whatever key it's asked for. */
const lookup: LookupAdapter = {
  service: 'fake',
  scheme: 'fake',
  async resolve(ctx, name) {
    return { service: 'fake', name, target: name, account: ctx.account, region: '', fifo: false }
  },
  async lookup(_ctx, _target, query) {
    return {
      found: true,
      observation: {
        body: { key: query.key, status: 'STORED' },
        attributes: {},
        meta: {},
        raw: {},
      },
    }
  },
}

function scenario(text: string): LoadedScenario {
  const { scenario, problems } = parseScenario(text, `${dir.path}/test.dye.yaml`)
  expect(problems).toEqual([])
  return scenario as LoadedScenario
}

const deps = (extra: Partial<InterpretDeps> = {}): InterpretDeps => ({
  fixtures: async () => new Map(),
  env: { TOKEN: 'secret' },
  projectRoot: dir.path,
  ...extra,
})

describe('the YAML interpreter, on a flow of fake adapters', () => {
  it('puts with typed vars, reaches taps and lookups, and keeps each step result', async () => {
    const clock = new FakeClock()
    const source = fakeSource()
    const tap = fakeTap(clock)
    const flow = defineFlow('shop', {
      sources: {
        orders: defineRef({
          service: 'fake',
          name: 'orders',
          adapter: source.adapter,
          source: source.adapter,
        }),
      },
      checkpoints: {
        events: tapRef(tap.adapter, 'events'),
        stored: defineRef({
          service: 'fake',
          name: 'orders-table',
          adapter: lookup,
          checkpoint: {
            kind: 'lookup',
            adapter: lookup,
            key: ({ dye }: { dye: string }) => ({ id: dye }),
            options: {},
          },
        }),
      },
    })
    const s = scenario(`name: on a flow
flow: shop
steps:
  - id: send
    put: orders
    body: { orderId: "\${dye}", qty: "\${vars.qty}", note: "qty \${vars.qty}" }
  - id: heard
    reach: events
    match: { body: { kind: placed } }
  - id: stored
    reach: stored
  - id: again
    put: orders
    body: { previous: "\${steps.send.meta.messageId}", token: "\${env.TOKEN}" }
  - id: quiet
    never: events
    equals: someone-else
    within: 1s
  - id: rest
    name: a short rest
    sleep: 10ms
assert:
  - latency: { from: send, to: heard, warnOver: 50ms }
`)
    const init: RunInit = {
      name: s.name,
      clock,
      flow,
      taps: fakeHost(clock),
      vars: { qty: 2 },
      log: createLogger('silent'),
    }
    const result = await clock.drive(
      executeRun(init, (run) => {
        tap.later(100, { orderId: run.dye, kind: 'other' })
        tap.later(200, { orderId: run.dye, kind: 'placed' })
        return interpret(run as AnyRun, s, deps())
      }),
    )
    const dye = result.report.entries.length > 0 ? (source.puts[0]?.dye as string) : ''
    expect(source.puts[0]?.payload).toEqual({ orderId: dye, qty: 2, note: 'qty 2' })
    expect(source.puts[1]?.payload).toEqual({ previous: 'm1', token: 'secret' })
    expect(result.value.steps.send).toMatchObject({ id: 'send', meta: { messageId: 'm1' } })
    expect(result.value.steps.heard).toMatchObject({
      body: { kind: 'placed' },
      checkpoint: 'heard',
    })
    expect(result.value.steps.stored).toMatchObject({
      body: { key: { id: dye }, status: 'STORED' },
    })
    expect(result.value.steps.quiet).toBeNull()
    expect(result.report.entries.map((e) => [e.id, e.label])).toEqual(
      expect.arrayContaining([
        ['send', 'put fake orders'],
        ['rest', 'a short rest'],
      ]),
    )
    expect(result.report.warnings).toEqual([
      expect.stringMatching(
        /^latency send → heard was ~200ms, over 50ms \(.*test\.dye\.yaml:23:5\)$/,
      ),
    ])
  })

  it('creates fixtures, runs steps and cleanup, then deletes fixtures in reverse', async () => {
    const seen: string[] = []
    const shared = defineFixture('sku', {
      create: async ({ api }, params: { stock: number }) => {
        seen.push('create shared')
        const res = await (api.shop as HttpClient).post('/skus', { stock: params.stock })
        return { id: res.body.id as string }
      },
      delete: async (_ctx, data) => {
        seen.push(`delete shared ${data.id}`)
      },
    })
    await dir.write('check.ts', 'export default async (run, args) => ({ dye: run.dye, args })\n')
    const s = scenario(`name: order of things
fixtures:
  - id: own
    create: { call: POST /skus, api: shop, body: { stock: 5 } }
    data: { id: $.body.id }
    delete: { call: "DELETE /skus/\${fixtures.own.id}", api: shop }
  - id: other
    use: sku
    with: { stock: 3 }
steps:
  - id: look
    call: GET /skus/\${fixtures.own.id}
    api: shop
    expect: { status: 200, body: { stock: 5 } }
  - id: polled
    eventually: { call: "GET /skus/\${fixtures.other.id}", api: shop }
    interval: 10ms
    expect: { body: { stock: 3 } }
  - id: checked
    eventually: { run: ./check.ts, with: { n: 1 } }
    expect: { value: { args: { n: 1 } } }
  - id: ran
    run: ./check.ts
    with: { look: "\${steps.look.status}" }
cleanup:
  - call: GET /skus/\${steps.look.body.stock}
    api: shop
`)
    const before = stub.requests.length
    const result = await executeRun(
      {
        name: s.name,
        clock: systemClock,
        apis: { shop: { baseUrl: stub.url } },
        log: createLogger('silent'),
      },
      (run) =>
        interpret(run as AnyRun, s, deps({ fixtures: async () => new Map([['sku', shared]]) })),
    )
    expect(result.value.steps.ran).toEqual({
      value: { dye: expect.any(String), args: { look: 200 } },
    })
    expect(result.value.steps.checked).toMatchObject({ value: { args: { n: 1 } } })
    const calls = stub.requests.slice(before).map((r) => `${r.method} ${r.path}`)
    expect(calls).toEqual([
      'POST /skus',
      'POST /skus',
      'GET /skus/s1',
      'GET /skus/s2',
      'GET /skus/5',
      'DELETE /skus/s1',
    ])
    expect(seen).toEqual(['create shared', 'delete shared s2'])
    // The shared fixture is deleted before the inline one: last in, first out.
    expect(result.report.cleanup.map((c) => c.label)).toEqual([
      'cleanup1',
      'delete other',
      'delete own',
    ])
  })

  it('fails a fixture whose create answers an error status, unless expect says otherwise', async () => {
    const s = scenario(`name: bad fixture
fixtures:
  - id: broken
    create: { call: GET /fail, api: shop }
steps:
  - sleep: 0
`)
    const error = (await executeRun(
      { name: s.name, apis: { shop: { baseUrl: stub.url } }, log: createLogger('silent') },
      (run) => interpret(run as AnyRun, s, deps()),
    ).catch((e: unknown) => e)) as Error
    expect(error).toBeInstanceOf(DyeAssertionError)
    expect(error.message).toMatch(
      /^fixture broken \(.*test\.dye\.yaml:3:5\): GET \/fail answered 500, so the fixture wasn't created/,
    )
    expect(reportOf(error)?.status).toBe('failed')
  })

  it('needs api for paths, and names unknown fixtures and missing AWS clients', async () => {
    const run = async (text: string, extra?: Partial<InterpretDeps>) =>
      (await executeRun(
        { name: 'x', apis: { shop: { baseUrl: stub.url } }, log: createLogger('silent') },
        (r) => interpret(r as AnyRun, scenario(text), deps(extra)),
      ).catch((e: unknown) => e)) as Error

    expect((await run('name: a\nsteps:\n  - call: GET /skus/1\n')).message).toContain(
      'GET /skus/1 is a path, so it needs api:',
    )
    const missing = await run(
      'name: b\nfixtures:\n  - { id: f, use: nope }\nsteps: [{ sleep: 0 }]\n',
    )
    expect(missing).toBeInstanceOf(DyeConfigError)
    expect(missing.message).toContain(
      `use: "nope" isn't a fixture in the config's fixtures modules`,
    )
    const noClient = await run(
      'name: c\nsteps:\n  - aws: { service: not-a-real-service, command: Ping }\n',
    )
    expect(noClient).toBeInstanceOf(DyeConfigError)
    expect(noClient.message).toContain(
      'needs @aws-sdk/client-not-a-real-service. Install it: npm install --save-dev @aws-sdk/client-not-a-real-service',
    )
    const noCommand = await run('name: d\nsteps:\n  - aws: { service: sqs, command: Fly }\n')
    expect(noCommand.message).toContain('@aws-sdk/client-sqs has no command Fly')
  })

  it("checks the aws step's ARNs with the account guard before loading anything", async () => {
    const error = (await executeRun(
      {
        name: 'guard',
        environment: {
          name: 'dev',
          region: 'us-east-1',
          accountId: '111111111111',
          localstack: false,
        },
        log: createLogger('silent'),
      },
      (run) =>
        interpret(
          run as AnyRun,
          scenario(
            'name: g\nsteps:\n  - aws: { service: not-installed, command: X, input: { Arn: "arn:aws:sns:us-east-1:222222222222:t" } }\n',
          ),
          deps(),
        ),
    ).catch((e: unknown) => e)) as Error
    expect(error).toBeInstanceOf(DyeGuardError)
    expect(arnsIn({ a: ['arn:x', { b: 'arn:y' }], c: 'no' })).toEqual(['arn:x', 'arn:y'])
  })
})
