import { join } from 'node:path'
import { dyeDir } from './config/local'
import type { Flow } from './flow'
import type { SharedLedgerStore, Vars } from './ports'
import type { DyeSpec } from './run/ids'
import type { RunInit } from './run/run'
import { buildApis, type Session } from './session'
import { BrokerClient, brokerAddress } from './taps/broker'
import { TapRouter } from './taps/router'
import { createTapHost } from './taps/session'
import type { TapService } from './taps/types'
import type { Duration } from './time/duration'

/**
 * Building a run from a session, shared by `dye.run`, `dye run` and `yamlSuite`, so TypeScript and
 * YAML runs can't drift in timeouts, markers, ledgers or taps.
 */

export interface RunRequest {
  name: string
  flow?: Flow
  /** The whole run, excluding cleanup. Default: config `defaults.timeout`, else 5m. */
  timeout?: Duration
  /** `reach` and `eventually`'s default. Default: config `defaults.within`, else 30s. */
  within?: Duration
  dyes?: Record<string, DyeSpec>
  /** Replaces the environment's vars (YAML merges its own with them first). */
  vars?: Vars
}

/** Everything a run needs from its session and the config (spec §7.2). */
export function runInitFor(session: Session, request: RunRequest): RunInit {
  const { config } = session.loaded
  const timeout = request.timeout ?? config.defaults?.timeout
  const within = request.within ?? config.defaults?.within
  return {
    name: request.name,
    owner: session.owner,
    environment: session.info,
    vars: request.vars ?? session.environment.vars,
    apis: buildApis(config, session),
    awsConfig: session.connection.awsConfig,
    adapterSession: session.adapters,
    taps: tapsFor(session),
    ...(request.flow ? { flow: request.flow } : {}),
    ledgerDir: join(dyeDir(session.loaded.root), 'ledger'),
    ...sharedLedgerFor(session),
    log: session.log,
    ...(config.cleanupFailures ? { cleanupFailures: config.cleanupFailures } : {}),
    ...(config.defaults?.cleanupTimeout !== undefined
      ? { cleanupTimeout: config.defaults.cleanupTimeout }
      : {}),
    ...(config.marker !== undefined ? { marker: config.marker } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    ...(within !== undefined ? { within } : {}),
    ...(request.dyes ? { dyes: request.dyes } : {}),
    ...(config.dye ? { dyeSpec: config.dye } : {}),
  }
}

/** Where the S3 ledger goes when the config doesn't say (spec §11.2). */
export const DEFAULT_LEDGER_PREFIX = 'dye-test/ledger'

const ledgers = new WeakMap<Session, SharedLedgerStore | undefined>()

/** The session's shared ledger store, for config `ledger.s3`; one per session. */
export function sharedLedgerStore(session: Session): SharedLedgerStore | undefined {
  if (!ledgers.has(session)) {
    const s3 = session.loaded.config.ledger?.s3
    const create = session.connection.createLedgerStore
    ledgers.set(
      session,
      s3 && create
        ? create.call(session.connection, {
            bucket: s3.bucket,
            prefix: s3.prefix ?? DEFAULT_LEDGER_PREFIX,
          })
        : undefined,
    )
  }
  return ledgers.get(session)
}

function sharedLedgerFor(session: Session): { sharedLedger?: SharedLedgerStore } {
  const store = sharedLedgerStore(session)
  return store ? { sharedLedger: store } : {}
}

const services = new WeakMap<Session, TapService>()

/**
 * One tap service per session (environment), shared by every run in the process: the test runner's
 * broker when the global setup started one for this environment, else a host in this process
 * (spec §9.1, §9.2).
 */
export function tapsFor(session: Session): TapService {
  let taps = services.get(session)
  if (!taps) {
    taps = new TapRouter({
      ...brokerFor(session),
      local: () => createTapHost(session),
      log: session.log,
    })
    services.set(session, taps)
  }
  return taps
}

/** The global setup's broker, if it serves this session's environment and account. */
function brokerFor(session: Session): { broker?: TapService } {
  const address = brokerAddress()
  if (!address) return {}
  if (address.environment !== session.info.name || address.account !== session.info.accountId) {
    session.log.debug(
      `the tap broker serves ${address.environment} (${address.account}); this run uses ${session.info.name}, so its taps are hosted here`,
    )
    return {}
  }
  return { broker: new BrokerClient(address) }
}
