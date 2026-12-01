import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface StubRequest {
  method: string
  path: string
  params: Record<string, string>
  query: URLSearchParams
  headers: IncomingHttpHeaders
  body: string
  json: unknown
}

export interface StubReply {
  status?: number
  headers?: Record<string, string>
  /** Objects are sent as JSON; strings as text. */
  body?: unknown
  /** Wait before replying, in milliseconds. */
  delayMs?: number
}

export type StubHandler = (request: StubRequest) => StubReply | Promise<StubReply>

export interface StubServer {
  url: string
  requests: StubRequest[]
  close(): Promise<void>
}

/**
 * A local HTTP server for tests. Routes look like `'GET /skus/:id'`. Unmatched requests get a 404.
 */
export async function startStubServer(routes: Record<string, StubHandler>): Promise<StubServer> {
  const compiled = Object.entries(routes).map(([key, handler]) => {
    const [method = 'GET', pattern = '/'] = key.split(' ')
    return { method, parts: pattern.split('/').filter(Boolean), handler }
  })
  const requests: StubRequest[] = []

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const body = Buffer.concat(chunks).toString('utf8')
    const url = new URL(req.url ?? '/', 'http://stub')
    const parts = url.pathname.split('/').filter(Boolean)

    let json: unknown
    try {
      json = body ? JSON.parse(body) : undefined
    } catch {
      json = undefined
    }

    for (const route of compiled) {
      if (route.method !== req.method || route.parts.length !== parts.length) continue
      const params: Record<string, string> = {}
      const ok = route.parts.every((part, i) => {
        const actual = parts[i] ?? ''
        if (part.startsWith(':')) {
          params[part.slice(1)] = decodeURIComponent(actual)
          return true
        }
        return part === actual
      })
      if (!ok) continue

      const request: StubRequest = {
        method: req.method ?? 'GET',
        path: url.pathname,
        params,
        query: url.searchParams,
        headers: req.headers,
        body,
        json,
      }
      requests.push(request)
      const reply = await route.handler(request)
      if (reply.delayMs) await new Promise((resolve) => setTimeout(resolve, reply.delayMs))
      const isText = typeof reply.body === 'string'
      const payload =
        reply.body === undefined ? '' : isText ? (reply.body as string) : JSON.stringify(reply.body)
      res.writeHead(reply.status ?? 200, {
        ...(payload && !isText ? { 'content-type': 'application/json' } : {}),
        ...(payload && isText ? { 'content-type': 'text/plain' } : {}),
        ...reply.headers,
      })
      res.end(payload)
      return
    }
    requests.push({
      method: req.method ?? 'GET',
      path: url.pathname,
      params: {},
      query: url.searchParams,
      headers: req.headers,
      body,
      json,
    })
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'no stub route' }))
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}
