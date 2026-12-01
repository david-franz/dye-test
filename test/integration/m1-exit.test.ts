// The M1 exit check (docs/plans/m1.md): through the public API, against LocalStack for the account
// guard and a local stub for the system's HTTP API, a test creates a fixture, waits with
// `eventually` for the API to show the result, cleans up even when it fails, and prints a trace.

import createClient from 'openapi-fetch'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearConfigCache } from '../../src/core/config/load'
import { formatRun } from '../../src/core/trace/format'
import { DyeNotReadyError, defineFixture, dye } from '../../src/index'
import { type StubServer, startStubServer } from '../helpers/stub-server'
import { configSource, makeTempDir, type TempDir } from '../helpers/temp'

const endpoint = process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566'

// A tiny inventory service: creating an order reserves stock a moment later, like an async pipeline.
const stock = new Map<string, number>()
const deleted: string[] = []
let ids = 0
let inventory: StubServer

beforeAll(async () => {
  inventory = await startStubServer({
    'GET /version': () => ({ body: { version: '1.4.2' } }),
    'POST /skus': (req) => {
      const id = `sku-${++ids}`
      stock.set(id, (req.json as { stock: number }).stock)
      return { status: 201, body: { id } }
    },
    'GET /skus/:id': (req) => {
      const id = req.params.id ?? ''
      return stock.has(id) ? { body: { id, stock: stock.get(id) } } : { status: 404, body: {} }
    },
    'DELETE /skus/:id': (req) => {
      deleted.push(req.params.id ?? '')
      stock.delete(req.params.id ?? '')
      return { status: 204 }
    },
    'POST /orders': (req) => {
      const { sku, qty } = req.json as { sku: string; qty: number }
      setTimeout(() => stock.set(sku, (stock.get(sku) ?? 0) - qty), 300)
      return { status: 202, body: { accepted: true } }
    },
  })
})
afterAll(async () => {
  await inventory.close()
})

let dir: TempDir
beforeEach(async () => {
  dir = await makeTempDir()
  clearConfigCache()
  const config = {
    environments: {
      local: {
        region: 'us-east-1',
        localstack: { endpoint },
        vars: { inventoryApi: inventory.url },
        ready: [],
      },
    },
    defaultEnvironment: 'local',
    allowedAccounts: [],
  }
  const extra = `
config.apis = { inventory: { baseUrl: ({ vars }: any) => vars.inventoryApi } }
;(config.environments as any).local.ready = [
  { name: 'inventory is up', call: 'GET /version', api: 'inventory', interval: '50ms', within: '5s', expect: { status: 200, body: { version: { $regex: '^1\\\\.' } } } },
]`
  vi.stubEnv('DYE_CONFIG', await dir.write('dye.config.ts', configSource(config, extra)))
  vi.stubEnv('DYE_ENV', '')
  vi.stubEnv('DYE_SKIP_READY', '')
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await dir.remove()
})

const sku = defineFixture('sku', {
  create: async ({ api }, params: { stock: number }) => {
    const res = await api.inventory?.post('/skus', { stock: params.stock })
    return { id: res?.body.id as string }
  },
  delete: async ({ api }, data) => {
    await api.inventory?.delete(`/skus/${data.id}`)
  },
})

describe('M1 exit check', () => {
  it('creates a fixture, waits for the result, cleans up and prints a trace', async () => {
    const result = await dye.run(async (run) => {
      const item = await run.fixture(sku, { stock: 5 })
      await run.step('order', () => run.api.inventory?.post('/orders', { sku: item.id, qty: 2 }))
      await run.eventually(
        'stock',
        async () => {
          const res = await run.api.inventory?.get(`/skus/${item.id}`)
          expect(res?.body.stock).toBe(3)
        },
        { interval: '100ms', within: '5s' },
      )
      return item
    })

    expect(deleted).toContain(result.value.id)
    expect(result.report).toMatchObject({
      status: 'passed',
      environment: 'local',
      localstack: true,
    })
    const trace = formatRun(result.report)
    expect(trace).toContain(
      '✓ M1 exit check > creates a fixture, waits for the result, cleans up and prints a trace',
    )
    expect(trace).toMatch(/\n {2}sku +create sku +\+\d+ms/)
    expect(trace).toMatch(/\n {2}order +step +\+\d+ms/)
    expect(trace).toMatch(/\n {2}stock +GET \/skus\/sku-\d+ \(\d+ tries\) +\+\d/)
    expect(trace).toContain('cleanup   delete sku')
    expect(trace).toContain('LocalStack: timings don’t reflect AWS')
  })

  it('still cleans up when the test fails, and says where it stopped', async () => {
    let created = ''
    const error = (await dye
      .run(async (run) => {
        created = (await run.fixture(sku, { stock: 5 })).id
        await run.eventually(
          'stock',
          async () => {
            const res = await run.api.inventory?.get(`/skus/${created}`)
            expect(res?.body.stock).toBe(0)
          },
          { interval: '50ms', within: '300ms' },
        )
      })
      .catch((e: unknown) => e)) as Error
    expect(deleted).toContain(created)
    expect(error.message).toMatch(/^eventually "stock" still failing after 300ms/)
    expect(error.message).toContain('last error: expected 5 to be +0')
    expect(error.message).toContain('stuck between sku and stock')
    expect(error.message).toContain(`last request: GET ${inventory.url}/skus/${created} → 200`)
  })

  it('does the same through a generated client using run.fetch', async () => {
    interface paths {
      '/skus/{id}': {
        get: {
          parameters: { path: { id: string } }
          responses: { 200: { content: { 'application/json': { id: string; stock: number } } } }
        }
      }
      '/orders': {
        post: {
          requestBody: { content: { 'application/json': { sku: string; qty: number } } }
          responses: { 202: { content: { 'application/json': { accepted: boolean } } } }
        }
      }
    }
    const result = await dye.run(async (run) => {
      const client = createClient<paths>({
        baseUrl: run.vars.inventoryApi as string,
        fetch: run.fetch,
      })
      const item = await run.fixture(sku, { stock: 4 })
      await client.POST('/orders', { body: { sku: item.id, qty: 1 } })
      return run.eventually(
        'stock',
        async () => {
          const { data } = await client.GET('/skus/{id}', { params: { path: { id: item.id } } })
          expect(data?.stock).toBe(3)
          return data
        },
        { interval: '100ms', within: '5s' },
      )
    })
    expect(result.value?.stock).toBe(3)
    expect(
      inventory.requests.some(
        (r) => r.path === '/orders' && r.headers['x-dye-test-run'] === result.report.runId,
      ),
    ).toBe(true)
  })

  it('refuses to start when the environment is not ready', async () => {
    const extra = `
config.apis = { inventory: { baseUrl: ${JSON.stringify(inventory.url)} } }
;(config.environments as any).local.ready = [
  { name: 'new version deployed', call: 'GET /version', api: 'inventory', interval: '50ms', within: '200ms', expect: { body: { version: '2.0.0' } } },
]`
    const config = {
      environments: { local: { region: 'us-east-1', localstack: { endpoint } } },
      defaultEnvironment: 'local',
      allowedAccounts: [],
    }
    clearConfigCache()
    vi.stubEnv('DYE_CONFIG', await dir.write('other/dye.config.ts', configSource(config, extra)))
    // The exported `dye` caches sessions per config file, so this one starts fresh.
    await expect(dye.run(() => {})).rejects.toThrow(DyeNotReadyError)
    vi.stubEnv('DYE_SKIP_READY', '1')
    await expect(dye.run(() => 'ran')).resolves.toMatchObject({ value: 'ran' })
  })
})
