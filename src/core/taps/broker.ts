// The broker (spec §9.2): one tap host for every worker of a test-runner invocation, so workers
// never take each other's messages and a topic has one tap queue. HTTP/1.1 with JSON over a Unix
// socket (a named pipe on Windows), with a random token.

import { randomBytes } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { Agent, createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DyeAssertionError,
  DyeConfigError,
  DyeError,
  type DyeErrorCode,
  DyeGuardError,
  DyeTapError,
  DyeTimeoutError,
} from '../errors'
import type { TapHost } from './host'
import type {
  DiagnoseQuery,
  TapAdapter,
  TapDiagnosis,
  TapHint,
  TapInfo,
  TapService,
  TapSpec,
  WaitQuery,
  WaitResult,
} from './types'

/** What workers get in `DYE_TEST_BROKER`. */
export interface BrokerAddress {
  socket: string
  token: string
  /** The broker's environment and account: workers on another one host their own taps. */
  environment: string
  account: string
}

/** A broker never holds a request longer than this; clients wait again. */
const MAX_WAIT_MS = 20_000

export function brokerAddress(env: NodeJS.ProcessEnv = process.env): BrokerAddress | undefined {
  const raw = env.DYE_TEST_BROKER
  if (!raw) return undefined
  try {
    const value = JSON.parse(raw) as BrokerAddress
    return typeof value.socket === 'string' && typeof value.token === 'string' ? value : undefined
  } catch {
    return undefined
  }
}

function socketPath(): string {
  const name = `dye-broker-${process.pid}-${randomBytes(4).toString('hex')}`
  return process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`)
}

const ERRORS: Partial<Record<DyeErrorCode, new (message: string) => DyeError>> = {
  config: DyeConfigError,
  guard: DyeGuardError,
  tap: DyeTapError,
  timeout: DyeTimeoutError,
  assertion: DyeAssertionError,
}

function toJson(error: unknown): { name: string; message: string; code?: string } {
  if (error instanceof DyeError)
    return { name: error.name, message: error.message, code: error.code }
  return { name: 'Error', message: error instanceof Error ? error.message : String(error) }
}

function fromJson(value: { name: string; message: string; code?: string }): Error {
  const Kind = value.code ? ERRORS[value.code as DyeErrorCode] : undefined
  return Kind ? new Kind(value.message) : new DyeTapError(`Tap broker: ${value.message}`)
}

export interface Broker {
  address: BrokerAddress
  close(): Promise<void>
}

/**
 * Serves a tap host to workers. Taps are opened with the broker's own adapters, by service, and
 * every ARN goes through the broker's account guard again.
 */
export async function startBroker(options: {
  host: TapHost
  adapters: Readonly<Record<string, TapAdapter>>
  guard: (arn: string) => void
  environment: string
  account: string
}): Promise<Broker> {
  const { host } = options
  const address: BrokerAddress = {
    socket: socketPath(),
    token: randomBytes(16).toString('hex'),
    environment: options.environment,
    account: options.account,
  }
  const routes: Record<string, (body: never, signal: AbortSignal) => Promise<unknown>> = {
    open: async ({ spec }: { spec: TapSpec }) => {
      const adapter = Object.hasOwn(options.adapters, spec.service)
        ? options.adapters[spec.service]
        : undefined
      if (!adapter) throw new DyeConfigError(`The broker has no tap adapter for ${spec.service}.`)
      if (spec.target.arn) options.guard(spec.target.arn)
      return host.open(adapter, spec)
    },
    include: ({ tapId, hint }: { tapId: string; hint: TapHint }) => host.include(tapId, hint),
    info: ({ tapId }: { tapId: string }) => host.info(tapId),
    begin: (run: { runId: string; startedAt: number }) => host.begin(run),
    wait: ({ query }: { query: WaitQuery }, signal) =>
      host.wait({ ...query, deadline: Math.min(query.deadline, Date.now() + MAX_WAIT_MS) }, signal),
    diagnose: ({ query }: { query: DiagnoseQuery }) => host.diagnose(query),
    end: ({ runId }: { runId: string }) => host.end(runId),
    health: async () => ({ environment: address.environment, account: address.account }),
  }

  const server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body ?? null))
    }
    if (req.headers['x-dye-broker-token'] !== address.token) {
      send(403, { error: { name: 'Error', message: 'wrong broker token' } })
      return
    }
    const route = routes[(req.url ?? '').replace(/^\//, '')]
    if (req.method !== 'POST' || !route) {
      send(404, { error: { name: 'Error', message: `no broker route ${req.method} ${req.url}` } })
      return
    }
    const gone = new AbortController()
    res.on('close', () => {
      if (!res.writableFinished) gone.abort()
    })
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => {
      raw += chunk
    })
    req.on('end', () => {
      Promise.resolve()
        .then(() => route((raw ? JSON.parse(raw) : {}) as never, gone.signal))
        .then(
          (value) => send(200, { value }),
          (error: unknown) => {
            if (!gone.signal.aborted) send(500, { error: toJson(error) })
          },
        )
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(address.socket, () => resolve())
  })
  server.unref()
  return {
    address,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      if (process.platform !== 'win32') await rm(address.socket, { force: true })
    },
  }
}

/** Connection problems mean no broker: the worker falls back to its own host (spec §9.2). */
export function isUnreachable(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code
  return code === 'ECONNREFUSED' || code === 'ENOENT' || code === 'ECONNRESET' || code === 'EPIPE'
}

/** A worker's view of the broker: the same TapService, over the socket. */
export class BrokerClient implements TapService {
  readonly #address: BrokerAddress
  readonly #agent = new Agent({ keepAlive: true })

  constructor(address: BrokerAddress) {
    this.#address = address
  }

  #call<T>(route: string, body: unknown, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const payload = JSON.stringify(body)
      const req = request(
        {
          socketPath: this.#address.socket,
          path: `/${route}`,
          method: 'POST',
          agent: this.#agent,
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
            'x-dye-broker-token': this.#address.token,
          },
          ...(signal ? { signal } : {}),
        },
        (res) => {
          let raw = ''
          res.setEncoding('utf8')
          res.on('data', (chunk: string) => {
            raw += chunk
          })
          res.on('end', () => {
            try {
              const parsed = JSON.parse(raw) as {
                value?: T
                error?: { name: string; message: string; code?: string }
              }
              if (parsed.error) reject(fromJson(parsed.error))
              else resolve(parsed.value as T)
            } catch (error) {
              reject(new DyeTapError(`The tap broker sent a bad response: ${String(error)}`))
            }
          })
        },
      )
      req.on('error', (error) => reject(signal?.aborted ? signal.reason : error))
      req.end(payload)
    })
  }

  health(): Promise<{ environment: string; account: string }> {
    return this.#call('health', {})
  }

  open(_adapter: TapAdapter, spec: TapSpec): Promise<TapInfo> {
    return this.#call('open', { spec })
  }

  include(tapId: string, hint: TapHint): Promise<TapInfo> {
    return this.#call('include', { tapId, hint })
  }

  info(tapId: string): Promise<TapInfo> {
    return this.#call('info', { tapId })
  }

  begin(run: { runId: string; startedAt: number }): Promise<void> {
    return this.#call('begin', run)
  }

  wait(query: WaitQuery, signal?: AbortSignal): Promise<WaitResult> {
    return this.#call('wait', { query }, signal)
  }

  diagnose(query: DiagnoseQuery): Promise<TapDiagnosis> {
    return this.#call('diagnose', { query })
  }

  end(runId: string): Promise<void> {
    return this.#call('end', { runId })
  }

  async close(): Promise<void> {
    this.#agent.destroy()
  }
}
