import createClient from 'openapi-fetch'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ExchangeRecorder } from '../../../src/core/run/exchanges'
import { executeRun } from '../../../src/core/run/run'
import { createRunFetch } from '../../../src/http/fetch'
import { type StubServer, startStubServer } from '../../helpers/stub-server'

let stub: StubServer

beforeAll(async () => {
  stub = await startStubServer({
    'GET /echo': (req) => ({ body: { headers: req.headers } }),
    'POST /echo': (req) => ({ status: 201, body: { received: req.json, headers: req.headers } }),
    'GET /inventory/skus/:id': (req) => ({ body: { id: req.params.id, stock: 3 } }),
    'GET /slow': () => ({ delayMs: 300, body: {} }),
  })
})
afterAll(async () => {
  await stub.close()
})

describe('createRunFetch', () => {
  it("applies the matching API's headers and signing, plus the marker", async () => {
    const runFetch = createRunFetch({
      marker: 'tester-01jx',
      apis: {
        other: { baseUrl: 'http://elsewhere.invalid' },
        inventory: {
          baseUrl: stub.url,
          headers: async () => ({ Authorization: 'Bearer abc', 'X-Team': 'orders' }),
          sign: async (req) => ({
            'X-Signed': `${req.method} ${req.url.pathname} ${req.body ? 'body' : 'nobody'}`,
          }),
        },
      },
    })
    const res = await runFetch(`${stub.url}/echo`, {
      method: 'POST',
      body: '{"a":1}',
      headers: { 'X-Team': 'mine' },
    })
    const json = (await res.json()) as { received: unknown; headers: Record<string, string> }
    expect(res.status).toBe(201)
    expect(json.received).toEqual({ a: 1 })
    expect(json.headers).toMatchObject({
      authorization: 'Bearer abc',
      'x-team': 'mine',
      'x-dye-test-run': 'tester-01jx',
      'x-signed': 'POST /echo body',
    })
  })

  it('leaves requests to unknown hosts alone apart from the marker', async () => {
    const runFetch = createRunFetch({
      marker: 'm',
      apis: { x: { baseUrl: 'http://elsewhere.invalid', headers: { a: 'b' } } },
    })
    const json = (await (await runFetch(new URL(`${stub.url}/echo`))).json()) as {
      headers: Record<string, string>
    }
    expect(json.headers.a).toBeUndefined()
    expect(json.headers['x-dye-test-run']).toBe('m')
  })

  it('records exchanges and returns an unread response', async () => {
    const recorder = new ExchangeRecorder()
    const runFetch = createRunFetch({ recorder })
    const res = await runFetch(new Request(`${stub.url}/echo`, { method: 'POST', body: '{"x":2}' }))
    expect(res.bodyUsed).toBe(false)
    expect(((await res.json()) as { received: unknown }).received).toEqual({ x: 2 })
    expect(recorder.all[0]).toMatchObject({ method: 'POST', status: 201, requestBody: '{"x":2}' })
  })

  it('keeps fetch semantics for failures, and applies a default timeout', async () => {
    const recorder = new ExchangeRecorder()
    const runFetch = createRunFetch({ recorder, apis: { s: { baseUrl: stub.url, timeoutMs: 50 } } })
    await expect(runFetch(`${stub.url}/slow`)).rejects.toThrow()
    expect(recorder.all[0]?.error).toBeDefined()
    // A caller's own signal replaces the default timeout.
    const res = await runFetch(`${stub.url}/slow`, { signal: AbortSignal.timeout(2_000) })
    expect(res.status).toBe(200)
  })
})

describe('run.fetch with a generated client', () => {
  interface paths {
    '/skus/{id}': {
      get: {
        parameters: { path: { id: string } }
        responses: { 200: { content: { 'application/json': { id: string; stock: number } } } }
      }
    }
  }

  it('works with openapi-fetch and shows up in the trace', async () => {
    const result = await executeRun(
      {
        name: 'generated',
        owner: 'tester',
        apis: { inventory: { baseUrl: `${stub.url}/inventory` } },
      },
      async (run) => {
        const inventory = createClient<paths>({
          baseUrl: `${stub.url}/inventory`,
          fetch: run.fetch,
        })
        return run.eventually('stock', async () => {
          const { data } = await inventory.GET('/skus/{id}', { params: { path: { id: 'sku-1' } } })
          expect(data?.stock).toBe(3)
          return data
        })
      },
    )
    expect(result.value).toEqual({ id: 'sku-1', stock: 3 })
    expect(result.trace.get('stock')?.label).toBe('GET /inventory/skus/sku-1')
    expect(result.report.exchanges[0]?.url).toBe(`${stub.url}/inventory/skus/sku-1`)
  })
})
