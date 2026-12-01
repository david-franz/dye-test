import { createServer } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DyeConfigError, DyeHttpError } from '../../../src/core/errors'
import { ExchangeRecorder } from '../../../src/core/run/exchanges'
import { createHttpClient, MARKER_HEADER, resolveUrl } from '../../../src/http/client'
import { type StubServer, startStubServer } from '../../helpers/stub-server'

let stub: StubServer

beforeAll(async () => {
  stub = await startStubServer({
    'GET /skus/:id': (req) => ({ body: { id: req.params.id, stock: 5 } }),
    'POST /skus': (req) => ({ status: 201, body: { id: 'sku-1', received: req.json } }),
    'GET /text': () => ({ body: 'plain text' }),
    'GET /empty': () => ({ status: 204 }),
    'GET /broken': () => ({ status: 500, body: { error: 'nope' } }),
    'GET /slow': () => ({ delayMs: 300, body: {} }),
    'GET /echo': (req) => ({
      body: { query: Object.fromEntries(req.query), headers: req.headers },
    }),
  })
})

afterAll(async () => {
  await stub.close()
})

describe('createHttpClient', () => {
  it('parses JSON responses and joins paths to the base URL', async () => {
    for (const baseUrl of [stub.url, `${stub.url}/`]) {
      const client = createHttpClient({ baseUrl })
      const res = await client.get('/skus/abc')
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ id: 'abc', stock: 5 })
      expect(res.headers['content-type']).toContain('application/json')
    }
  })

  it('sends objects as JSON', async () => {
    const client = createHttpClient({ baseUrl: stub.url })
    const res = await client.post('skus', { name: 'dye-1', stock: 5 })
    expect(res.status).toBe(201)
    expect(res.body.received).toEqual({ name: 'dye-1', stock: 5 })
    expect(stub.requests.at(-1)?.headers['content-type']).toBe('application/json')
  })

  it('returns text and empty bodies as they are', async () => {
    const client = createHttpClient({ baseUrl: stub.url })
    expect((await client.get('/text')).body).toBe('plain text')
    expect((await client.get('/empty')).body).toBeUndefined()
  })

  it('never throws on a non-2xx status', async () => {
    const res = await createHttpClient({ baseUrl: stub.url }).get('/broken')
    expect(res.status).toBe(500)
    expect(res.body).toEqual({ error: 'nope' })
  })

  it('adds query parameters, skipping undefined ones', async () => {
    const res = await createHttpClient({ baseUrl: stub.url }).get('/echo', {
      query: { a: 1, b: 'x y', c: undefined, d: true },
    })
    expect(res.body.query).toEqual({ a: '1', b: 'x y', d: 'true' })
  })

  it('adds the marker header, default headers, per-request headers and signed headers', async () => {
    const client = createHttpClient({
      baseUrl: stub.url,
      marker: 'dfranz-01jx',
      headers: async () => ({ Authorization: 'Bearer t', 'X-Team': 'a' }),
      sign: async (req) => ({ 'X-Signed': `${req.method} ${req.url.pathname}` }),
    })
    const res = await client.get('/echo', { headers: { 'X-Team': 'b' } })
    expect(res.body.headers).toMatchObject({
      [MARKER_HEADER]: 'dfranz-01jx',
      authorization: 'Bearer t',
      'x-team': 'b',
      'x-signed': 'GET /echo',
    })
  })

  it('leaves the marker off when asked', async () => {
    const res = await createHttpClient({ baseUrl: stub.url, marker: false }).get('/echo')
    expect(res.body.headers[MARKER_HEADER]).toBeUndefined()
  })

  it('accepts absolute URLs without a base URL, and rejects relative ones', async () => {
    const client = createHttpClient()
    expect((await client.get(`${stub.url}/skus/1`)).status).toBe(200)
    await expect(client.get('/skus/1')).rejects.toThrow(DyeConfigError)
  })

  it('fails with a DyeHttpError on timeouts', async () => {
    const client = createHttpClient({ baseUrl: stub.url })
    const error = await client.get('/slow', { timeout: '50ms' }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DyeHttpError)
    expect((error as Error).message).toBe(`GET ${stub.url}/slow timed out after 50ms`)
  })

  it('fails with a DyeHttpError naming the cause when nothing is listening', async () => {
    const port = await freePort()
    const error = await createHttpClient()
      .get(`http://127.0.0.1:${port}/x`)
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DyeHttpError)
    expect((error as Error).message).toMatch(/failed: ECONNREFUSED/)
  })

  it('stops when the run signal aborts', async () => {
    const controller = new AbortController()
    const client = createHttpClient({ baseUrl: stub.url, signal: controller.signal })
    const pending = client.get('/slow')
    controller.abort(new Error('run timed out'))
    await expect(pending).rejects.toThrow(`GET ${stub.url}/slow aborted`)
  })

  it('records exchanges, including failures', async () => {
    const recorder = new ExchangeRecorder()
    const client = createHttpClient({ baseUrl: stub.url, recorder })
    await client.post('/skus', { a: 1 })
    await client.get('/slow', { timeout: '20ms' }).catch(() => {})
    expect(recorder.all).toHaveLength(2)
    expect(recorder.all[0]).toMatchObject({
      method: 'POST',
      url: `${stub.url}/skus`,
      status: 201,
      requestBody: '{"a":1}',
    })
    expect(recorder.all[0]?.responseBody).toContain('sku-1')
    expect(recorder.all[1]).toMatchObject({ method: 'GET', error: 'timed out after 20ms' })
  })
})

describe('resolveUrl', () => {
  it('joins without doubling or losing slashes', () => {
    expect(resolveUrl('http://h/api/', '/v1/x').toString()).toBe('http://h/api/v1/x')
    expect(resolveUrl('http://h/api', 'v1/x').toString()).toBe('http://h/api/v1/x')
  })
})

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}
