import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { defineFixture, type Fixture } from '../../../src/core/cleanup/fixture'
import { loadFixtureRegistry } from '../../../src/core/cleanup/fixture-registry'
import {
  findStaleLedgers,
  LocalLedger,
  readLedgers,
  replayLedger,
} from '../../../src/core/cleanup/ledger'
import { DyeCleanupError, DyeConfigError } from '../../../src/core/errors'
import { createLogger } from '../../../src/core/log'
import { executeRun, type RunInit } from '../../../src/core/run/run'
import { createHttpClient } from '../../../src/http/client'
import { FakeClock } from '../../helpers/fake-clock'
import { type StubServer, startStubServer } from '../../helpers/stub-server'
import { makeTempDir, type TempDir } from '../../helpers/temp'

let stub: StubServer
let dir: TempDir
let nextId = 0
let failDeletes = false
const live = new Set<string>()

beforeAll(async () => {
  stub = await startStubServer({
    'POST /skus': (req) => {
      const id = `sku-${++nextId}`
      live.add(id)
      return { status: 201, body: { id, ...(req.json as object) } }
    },
    'DELETE /skus/:id': (req) => {
      if (failDeletes) return { status: 500, body: { error: 'boom' } }
      live.delete(req.params.id ?? '')
      return { status: 204 }
    },
  })
})
afterAll(async () => {
  await stub.close()
})

beforeEach(async () => {
  dir = await makeTempDir()
  failDeletes = false
  live.clear()
})
afterEach(async () => {
  await dir.remove()
})

const sku = defineFixture('sku', {
  create: async ({ api }, params: { stock: number }) => {
    const res = await api.inventory?.post('/skus', { stock: params.stock })
    return { id: res?.body.id as string }
  },
  delete: async ({ api }, data) => {
    const res = await api.inventory?.delete(`/skus/${data.id}`)
    if (res?.status !== 204) throw new Error(`DELETE /skus/${data.id} returned ${res?.status}`)
  },
})

const warnings: string[] = []
const init = (overrides: Partial<RunInit> = {}): RunInit => ({
  name: 'fixtures',
  owner: 'tester',
  apis: { inventory: { baseUrl: stub.url } },
  ledgerDir: join(dir.path, 'ledger'),
  log: { debug: () => {}, info: () => {}, warn: (m) => warnings.push(m) },
  ...overrides,
})

describe('run.fixture', () => {
  it('creates the fixture, traces it, and deletes it afterwards', async () => {
    const result = await executeRun(init(), async (run) => {
      const item = await run.fixture(sku, { stock: 5 })
      expect(live.has(item.id)).toBe(true)
      return item
    })
    expect(live.has(result.value.id)).toBe(false)
    expect(result.trace.get('sku')).toMatchObject({
      kind: 'fixture',
      label: 'create sku',
      status: 'ok',
    })
    expect(result.report.cleanup).toEqual([
      expect.objectContaining({ label: 'delete sku', status: 'ok' }),
    ])
  })

  it('gives later fixtures the data of earlier ones, and deletes in reverse order', async () => {
    const order: string[] = []
    const pair = defineFixture('pair', {
      create: ({ fixtures }) => ({ first: (fixtures.sku as { id: string }).id }),
      delete: () => {
        order.push('pair')
      },
    })
    const result = await executeRun(init(), async (run) => {
      run.onCleanup(() => order.push('registered first'), 'first')
      await run.fixture(sku, { stock: 1 })
      run.onCleanup(() => order.push('between'), 'between')
      return run.fixture(pair)
    })
    expect(result.value.first).toMatch(/^sku-/)
    expect(order).toEqual(['pair', 'between', 'registered first'])
    expect(result.report.cleanup.map((c) => c.label)).toEqual([
      'delete pair',
      'between',
      'delete sku',
      'first',
    ])
  })

  it('deletes fixtures even when the run timed out', async () => {
    const error = (await executeRun(init({ timeout: '100ms' }), async (run) => {
      await run.fixture(sku, { stock: 2 })
      await run.sleep('10s')
    }).catch((e: unknown) => e)) as Error
    expect(error.message).toMatch(/^The run timed out after 100ms/)
    expect(live.size).toBe(0)
  })

  it('passes cleanup callbacks a context with the API clients', async () => {
    let deleted = false
    await executeRun(init(), async (run) => {
      const res = await run.api.inventory?.post('/skus', {})
      run.onCleanup(async (ctx) => {
        deleted = (await ctx.api.inventory?.delete(`/skus/${res?.body.id}`))?.status === 204
      }, 'raw sku')
    })
    expect(deleted).toBe(true)
  })

  it('insists fixture data is plain JSON', async () => {
    const dated = defineFixture('dated', {
      create: () => ({ when: new Date() }) as never,
      delete: () => {},
    })
    const error = await executeRun(init(), (run) => run.fixture(dated)).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DyeConfigError)
    expect((error as Error).message).toContain(
      'Fixture "dated" returned data.when that isn\'t plain JSON (a Date instance)',
    )

    const ok = defineFixture('ok', {
      create: () => ({ id: 'x', note: undefined }) as never,
      delete: () => {},
    })
    await expect(executeRun(init(), (run) => run.fixture(ok))).resolves.toBeDefined()
  })
})

describe('cleanup failures', () => {
  it('warn by default, keep the ledger, and still pass', async () => {
    warnings.length = 0
    failDeletes = true
    const result = await executeRun(init(), (run) => run.fixture(sku, { stock: 1 }))
    expect(result.report.status).toBe('passed')
    expect(result.report.cleanup[0]).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('returned 500'),
    })
    expect(result.report.ledgerFile).toBe(join(dir.path, 'ledger', `${result.report.runId}.jsonl`))
    expect(warnings[0]).toContain('cleanup failed for "fixtures"')
    expect(warnings[0]).toContain('"dye sweep" will retry it')
  })

  it('fail the test when cleanupFailures is fail', async () => {
    failDeletes = true
    const error = (await executeRun(init({ cleanupFailures: 'fail' }), (run) =>
      run.fixture(sku, { stock: 1 }),
    ).catch((e: unknown) => e)) as Error
    expect(error).toBeInstanceOf(DyeCleanupError)
    expect(error.message).toMatch(/^Cleanup failed for run \w{6}:\n {2}delete sku: failed/)
    expect(error.message).toContain('ledger    kept for "dye sweep"')
  })

  it('time out slow cleanups within the budget', async () => {
    const clock = new FakeClock()
    const slow = defineFixture('slow', {
      create: () => ({ id: 1 }),
      delete: () => clock.sleep(60_000),
    })
    // No ledger: FakeClock.drive can't tell real file I/O from waiting on the clock.
    const result = await clock.drive(
      executeRun(init({ clock, cleanupTimeout: '5s', ledgerDir: undefined }), (run) =>
        run.fixture(slow),
      ),
    )
    expect(result.report.cleanup[0]).toMatchObject({ label: 'delete slow', status: 'timeout' })
  })
})

describe('the ledger', () => {
  it('is removed once every cleanup succeeds, and never created for runs without fixtures', async () => {
    await executeRun(init(), (run) => run.fixture(sku, { stock: 1 }))
    await executeRun(init(), () => {})
    expect(await readdir(join(dir.path, 'ledger'))).toEqual([])
  })

  it('lets sweep replay what a failed cleanup left behind', async () => {
    failDeletes = true
    const result = await executeRun(init(), (run) => run.fixture(sku, { stock: 1 }))
    expect(live.size).toBe(1)

    const stale = await findStaleLedgers(join(dir.path, 'ledger'), { olderThanMs: 0 })
    expect(stale).toHaveLength(1)
    expect(stale[0]?.pending).toEqual([
      expect.objectContaining({
        kind: 'fixture',
        name: 'sku',
        owner: 'tester',
        runId: result.report.runId,
      }),
    ])

    failDeletes = false
    const results = await replayLedger(stale[0] as never, {
      registry: new Map<string, Fixture>([['sku', sku as Fixture]]),
      context: context(),
    })
    expect(results.map((r) => r.status)).toEqual(['ok'])
    expect(live.size).toBe(0)
    expect(await readdir(join(dir.path, 'ledger'))).toEqual([])
  })

  it('survives a crash: entries without "done" are replayed, unknown fixtures reported', async () => {
    const ledgerDir = join(dir.path, 'ledger')
    const ledger = new LocalLedger(ledgerDir, {
      runId: 'tester-crashed',
      owner: 'tester',
      environment: 'dev',
    })
    const created = await createHttpClient({ baseUrl: stub.url }).post('/skus', {})
    await ledger.record('fixture', 'sku', { id: created.body.id }, Date.now() - 2 * 3_600_000)
    await ledger.record('fixture', 'gone', { id: 'x' })
    // The process "dies" here: no done lines, no finish().

    expect(await findStaleLedgers(ledgerDir, { olderThanMs: 3_600_000 })).toHaveLength(1)
    const [crashed] = await readLedgers(ledgerDir)
    const results = await replayLedger(crashed as never, {
      registry: new Map<string, Fixture>([['sku', sku as Fixture]]),
      context: context(),
    })
    expect(results.map((r) => [r.entry.name, r.status])).toEqual([
      ['gone', 'unknown'],
      ['sku', 'ok'],
    ])
    expect(live.has(created.body.id)).toBe(false)
    const [after] = await readLedgers(ledgerDir)
    expect(after?.pending.map((e) => e.name)).toEqual(['gone'])
  })
})

describe('loadFixtureRegistry', () => {
  const source = (names: string[]) => `
import { defineFixture } from ${JSON.stringify(join(process.cwd(), 'src/core/cleanup/fixture.ts'))}
${names.map((n) => `export const ${n} = defineFixture('${n}', { create: () => ({}), delete: () => {} })`).join('\n')}
export const notAFixture = 42
`

  it('finds fixtures exported by the modules matching the globs', async () => {
    await dir.write('e2e/fixtures/a.ts', source(['sku', 'customer']))
    await dir.write('e2e/fixtures/b.ts', source(['order']))
    const registry = await loadFixtureRegistry(['e2e/fixtures/*.ts'], dir.path)
    expect([...registry.keys()].sort()).toEqual(['customer', 'order', 'sku'])
  })

  it('refuses two fixtures with the same name', async () => {
    await dir.write('f/a.ts', source(['sku']))
    await dir.write('f/b.ts', source(['sku']))
    await expect(loadFixtureRegistry(['f/*.ts'], dir.path)).rejects.toThrow(
      'Two fixtures are named "sku"',
    )
  })
})

function context() {
  const http = createHttpClient()
  return {
    environment: { name: 'dev', region: 'us-east-1', accountId: '', localstack: false },
    vars: {},
    api: { inventory: createHttpClient({ baseUrl: stub.url }) },
    http,
    fetch: globalThis.fetch,
    aws: { config: {} },
    log: createLogger('silent'),
  }
}
