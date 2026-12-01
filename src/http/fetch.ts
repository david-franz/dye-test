import { DEFAULTS } from '../core/defaults'
import { clip, type ExchangeRecorder } from '../core/run/exchanges'
import { MARKER_HEADER, type RequestSigner } from './client'

/** Config `run.fetch` applies to requests whose URL starts with an API's `baseUrl`. */
export interface FetchApi {
  baseUrl: string
  headers?:
    | Record<string, string>
    | (() => Record<string, string> | Promise<Record<string, string>>)
  sign?: RequestSigner
  timeoutMs?: number
}

export interface RunFetchInit {
  apis?: Readonly<Record<string, FetchApi>>
  marker?: string | false
  /** The run's signal; a function is read per request (see HttpClientInit.signal). */
  signal?: AbortSignal | (() => AbortSignal | undefined)
  recorder?: ExchangeRecorder
  fetch?: typeof fetch
}

/**
 * A standard `fetch` for generated API clients (spec §7.9): openapi-fetch, hey-api, orval,
 * openapi-generator's typescript-fetch, and so on. Requests get the matching API's headers and
 * signing, the marker header, a default timeout, and are recorded for traces and `eventually`.
 * Errors are fetch's own, so the clients behave exactly as they would with the global fetch.
 */
export function createRunFetch(init: RunFetchInit = {}): typeof fetch {
  const baseFetch = init.fetch ?? fetch
  const apis = Object.values(init.apis ?? {}).sort((a, b) => b.baseUrl.length - a.baseUrl.length)

  const runFetch = async (
    input: string | URL | Request,
    options?: RequestInit,
  ): Promise<Response> => {
    const request = new Request(input, options)
    const url = new URL(request.url)
    const api = apis.find((candidate) =>
      request.url.startsWith(candidate.baseUrl.replace(/\/+$/, '')),
    )

    const headers: Record<string, string> = {}
    const apiHeaders =
      typeof api?.headers === 'function' ? await api.headers() : (api?.headers ?? {})
    for (const [key, value] of Object.entries(apiHeaders)) headers[key.toLowerCase()] = value
    request.headers.forEach((value, key) => {
      headers[key] = value
    })
    if (init.marker && !headers[MARKER_HEADER]) headers[MARKER_HEADER] = init.marker

    const body = hasBody(request.method) ? new Uint8Array(await request.arrayBuffer()) : undefined
    if (api?.sign) {
      const signed = await api.sign({
        method: request.method,
        url,
        headers,
        ...(body && body.byteLength > 0 ? { body } : {}),
      })
      for (const [key, value] of Object.entries(signed)) headers[key.toLowerCase()] = value
    }

    // A signal passed in the init replaces the default timeout (spec §7.9).
    const runSignal = typeof init.signal === 'function' ? init.signal() : init.signal
    const signals = [request.signal, runSignal].filter((s): s is AbortSignal => s !== undefined)
    if (!options?.signal)
      signals.push(AbortSignal.timeout(api?.timeoutMs ?? DEFAULTS.httpTimeoutMs))

    const started = Date.now()
    const recorded = {
      method: request.method,
      url: request.url,
      at: started,
      ...(body && body.byteLength > 0 ? { requestBody: clip(new TextDecoder().decode(body)) } : {}),
    }
    let response: Response
    try {
      response = await baseFetch(request.url, {
        method: request.method,
        headers,
        ...(body && body.byteLength > 0 ? { body } : {}),
        redirect: request.redirect,
        signal: AbortSignal.any(signals),
      })
    } catch (error) {
      init.recorder?.record({
        ...recorded,
        durationMs: Date.now() - started,
        error: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
    const text = await response.clone().text()
    init.recorder?.record({
      ...recorded,
      status: response.status,
      durationMs: Date.now() - started,
      responseBody: clip(text),
    })
    return response
  }
  return runFetch as typeof fetch
}

function hasBody(method: string): boolean {
  return !['GET', 'HEAD'].includes(method.toUpperCase())
}
