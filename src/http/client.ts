import { DEFAULTS } from '../core/defaults'
import { DyeConfigError, DyeHttpError } from '../core/errors'
import { clip, type ExchangeRecorder } from '../core/run/exchanges'
import { type Duration, formatDuration, parseDuration } from '../core/time/duration'

export const MARKER_HEADER = 'x-dye-test-run'

/**
 * The default type of a response body. It's `any` on purpose: tests read bodies directly
 * (`res.body.stock`) and assert on them, so forcing a cast on every read adds nothing. Pass a type
 * argument (`client.get<Sku>(...)`) for a typed body.
 */
// biome-ignore lint/suspicious/noExplicitAny: see above.
export type ResponseBody = any

/** A response. `body` is parsed when the content type is JSON, otherwise it's text. */
export interface HttpResponse<T = ResponseBody> {
  status: number
  headers: Record<string, string>
  body: T
}

export type Query = Record<string, string | number | boolean | undefined>

export interface RequestOptions {
  query?: Query
  headers?: Record<string, string>
  timeout?: Duration
  signal?: AbortSignal
}

export interface HttpRequest extends RequestOptions {
  method: string
  path: string
  body?: unknown
}

/** `run.api.<name>` and `run.http` (spec §7.9). Never throws on a non-2xx status. */
export interface HttpClient {
  get<T = ResponseBody>(path: string, options?: RequestOptions): Promise<HttpResponse<T>>
  delete<T = ResponseBody>(path: string, options?: RequestOptions): Promise<HttpResponse<T>>
  post<T = ResponseBody>(
    path: string,
    body?: unknown,
    options?: RequestOptions,
  ): Promise<HttpResponse<T>>
  put<T = ResponseBody>(
    path: string,
    body?: unknown,
    options?: RequestOptions,
  ): Promise<HttpResponse<T>>
  patch<T = ResponseBody>(
    path: string,
    body?: unknown,
    options?: RequestOptions,
  ): Promise<HttpResponse<T>>
  request<T = ResponseBody>(request: HttpRequest): Promise<HttpResponse<T>>
}

/** What a request signer sees and returns (SigV4 arrives in M1 step 2). */
export interface SignableRequest {
  method: string
  url: URL
  headers: Record<string, string>
  body?: string | Uint8Array
}
export type RequestSigner = (request: SignableRequest) => Promise<Record<string, string>>

export interface HttpClientInit {
  /** Relative paths are joined to this. Without it, paths must be absolute URLs. */
  baseUrl?: string
  headers?:
    | Record<string, string>
    | (() => Record<string, string> | Promise<Record<string, string>>)
  sign?: RequestSigner
  /** The run id for the marker header, or false to leave it off. */
  marker?: string | false
  timeoutMs?: number
  /**
   * Aborts requests (the run's signal). A function is read per request: runs use this so requests
   * made during cleanup aren't aborted by a run that already timed out.
   */
  signal?: AbortSignal | (() => AbortSignal | undefined)
  recorder?: ExchangeRecorder
  fetch?: typeof fetch
}

export function createHttpClient(init: HttpClientInit = {}): HttpClient {
  const request = async <T>(req: HttpRequest): Promise<HttpResponse<T>> => send<T>(init, req)
  return {
    get: (path, options) => request({ ...options, method: 'GET', path }),
    delete: (path, options) => request({ ...options, method: 'DELETE', path }),
    post: (path, body, options) => request({ ...options, method: 'POST', path, body }),
    put: (path, body, options) => request({ ...options, method: 'PUT', path, body }),
    patch: (path, body, options) => request({ ...options, method: 'PATCH', path, body }),
    request,
  }
}

async function send<T>(init: HttpClientInit, req: HttpRequest): Promise<HttpResponse<T>> {
  const method = req.method.toUpperCase()
  const url = resolveUrl(init.baseUrl, req.path, req.query)
  const timeoutMs =
    req.timeout !== undefined
      ? parseDuration(req.timeout, 'timeout')
      : (init.timeoutMs ?? DEFAULTS.httpTimeoutMs)

  const base = typeof init.headers === 'function' ? await init.headers() : (init.headers ?? {})
  const headers: Record<string, string> = lowerKeys({ ...base, ...req.headers })
  const body = encodeBody(req.body, headers)
  if (init.marker) headers[MARKER_HEADER] = init.marker
  if (init.sign)
    Object.assign(
      headers,
      lowerKeys(await init.sign({ method, url, headers, ...(body !== undefined ? { body } : {}) })),
    )

  const timeout = AbortSignal.timeout(timeoutMs)
  const runSignal = typeof init.signal === 'function' ? init.signal() : init.signal
  const signals = [timeout, runSignal, req.signal].filter((s): s is AbortSignal => s !== undefined)
  const started = Date.now()
  const doFetch = init.fetch ?? fetch
  const recorded = {
    method,
    url: url.toString(),
    at: started,
    ...(typeof body === 'string' ? { requestBody: clip(body) } : {}),
  }

  let response: Response
  try {
    response = await doFetch(url, { method, headers, body, signal: AbortSignal.any(signals) })
  } catch (error) {
    const reason = timeout.aborted
      ? `timed out after ${formatDuration(timeoutMs)}`
      : runSignal?.aborted || req.signal?.aborted
        ? 'aborted'
        : describeFetchError(error)
    init.recorder?.record({ ...recorded, durationMs: Date.now() - started, error: reason })
    throw new DyeHttpError(
      `${method} ${url} ${reason.startsWith('timed out') || reason === 'aborted' ? reason : `failed: ${reason}`}`,
      {
        cause: error,
      },
    )
  }

  const text = await response.text()
  const responseHeaders = Object.fromEntries(response.headers.entries())
  init.recorder?.record({
    ...recorded,
    status: response.status,
    durationMs: Date.now() - started,
    responseBody: clip(text),
  })
  return {
    status: response.status,
    headers: responseHeaders,
    body: decodeBody(text, responseHeaders) as T,
  }
}

/** Joins `path` to `baseUrl` and adds the query. Absolute URLs are used as they are. */
export function resolveUrl(baseUrl: string | undefined, path: string, query?: Query): URL {
  let url: URL
  if (/^https?:\/\//i.test(path)) url = new URL(path)
  else if (baseUrl) url = new URL(`${baseUrl.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`)
  else {
    throw new DyeConfigError(
      `"${path}" is a relative path, but this client has no baseUrl. Use an absolute URL, or an API from config (run.api.<name>).`,
    )
  }
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) url.searchParams.append(key, String(value))
  }
  return url
}

function encodeBody(
  body: unknown,
  headers: Record<string, string>,
): string | Uint8Array | undefined {
  if (body === undefined) return undefined
  if (typeof body === 'string' || body instanceof Uint8Array) return body
  headers['content-type'] ??= 'application/json'
  return JSON.stringify(body)
}

function decodeBody(text: string, headers: Record<string, string>): unknown {
  if (text === '') return undefined
  if (/\bjson\b/i.test(headers['content-type'] ?? '')) {
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }
  return text
}

function lowerKeys(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
}

function describeFetchError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const cause = error.cause as { code?: string; message?: string } | undefined
  if (cause?.code) return `${cause.code}${cause.message ? ` (${cause.message})` : ''}`
  return error.message
}
