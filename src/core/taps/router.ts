import { errorSummary } from '../errors'
import type { Logger } from '../log'
import { isUnreachable } from './broker'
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

const BROKER = 'b:'
const LOCAL = 'l:'

/**
 * Sends each tap to the broker when there is one, or to a host in this process (spec §9.2):
 * - taps with a function `decode` stay local, since functions can't cross the socket;
 * - if the broker can't be reached, this process falls back to its own host, with a warning.
 * Tap ids are prefixed with where the tap lives.
 */
export class TapRouter implements TapService {
  #broker: TapService | undefined
  readonly #createLocal: () => TapService
  #local: TapService | undefined
  readonly #log: Logger
  readonly #runs = new Map<string, number>()

  constructor(options: { broker?: TapService; local: () => TapService; log: Logger }) {
    this.#broker = options.broker
    this.#createLocal = options.local
    this.#log = options.log
  }

  #localHost(): TapService {
    if (!this.#local) {
      this.#local = this.#createLocal()
      for (const [runId, startedAt] of this.#runs) void this.#local.begin({ runId, startedAt })
    }
    return this.#local
  }

  /** Runs `fn` on the broker; if it's gone, warns once and returns undefined. */
  async #onBroker<T>(fn: (broker: TapService) => Promise<T>): Promise<T | undefined> {
    const broker = this.#broker
    if (!broker) return undefined
    try {
      return await fn(broker)
    } catch (error) {
      if (!isUnreachable(error)) throw error
      this.#broker = undefined
      this.#log.warn(
        `the tap broker can't be reached (${errorSummary(error)}), so this process hosts its own taps`,
      )
      return undefined
    }
  }

  #route(tapId: string): { service: TapService; id: string } {
    if (tapId.startsWith(BROKER) && this.#broker)
      return { service: this.#broker, id: tapId.slice(2) }
    return { service: this.#localHost(), id: tapId.slice(2) }
  }

  async open(adapter: TapAdapter, spec: TapSpec): Promise<TapInfo> {
    if (typeof spec.options.decode !== 'function') {
      const info = await this.#onBroker((broker) => broker.open(adapter, spec))
      if (info) return { ...info, tapId: BROKER + info.tapId }
    }
    const info = await this.#localHost().open(adapter, spec)
    return { ...info, tapId: LOCAL + info.tapId }
  }

  async include(tapId: string, hint: TapHint): Promise<TapInfo> {
    const { service, id } = this.#route(tapId)
    return { ...(await service.include(id, hint)), tapId }
  }

  async info(tapId: string): Promise<TapInfo> {
    const { service, id } = this.#route(tapId)
    return { ...(await service.info(id)), tapId }
  }

  async begin(run: { runId: string; startedAt: number }): Promise<void> {
    this.#runs.set(run.runId, run.startedAt)
    await this.#onBroker((broker) => broker.begin(run))
    await this.#local?.begin(run)
  }

  wait(query: WaitQuery, signal?: AbortSignal): Promise<WaitResult> {
    const { service, id } = this.#route(query.tapId)
    return service.wait({ ...query, tapId: id }, signal)
  }

  diagnose(query: DiagnoseQuery): Promise<TapDiagnosis> {
    const { service, id } = this.#route(query.tapId)
    return service.diagnose({ ...query, tapId: id })
  }

  async end(runId: string): Promise<void> {
    this.#runs.delete(runId)
    await this.#onBroker((broker) => broker.end(runId))
    await this.#local?.end(runId)
  }

  async close(): Promise<void> {
    await this.#broker?.close()
    await this.#local?.close()
  }
}
