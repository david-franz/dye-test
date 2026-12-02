import type { HttpClientInit } from '../http/client'
import type { AdapterSession } from './adapters'
import { partitionOf } from './arn'
import { explicitProfile, resolveEnvironment, selectEnvironment } from './config/environment'
import { type LoadedConfig, loadConfig } from './config/load'
import { readLocalOverrides, readLocalState } from './config/local'
import type { DyeConfig, EnvContext } from './config/schema'
import { createLogger, type Logger } from './log'
import type { Connection, EnvInfo, EnvironmentConnector, ResolvedEnvironment } from './ports'
import { defaultOwner, sanitizeOwner } from './run/ids'
import type { ApiClientSpec } from './run/run'
import { parseDuration } from './time/duration'

/** A connected environment: config, environment, verified identity. Cached per process. */
export interface Session {
  loaded: LoadedConfig
  environment: ResolvedEnvironment
  connection: Connection
  info: EnvInfo
  owner: string
  log: Logger
  /** Identity, ARN guard and resolution cache for adapters, shared by the session's runs. */
  adapters: AdapterSession
}

export interface SessionRequest {
  /** Environment chosen in code (RunOptions.env) or by the CLI's --env. */
  env?: { name: string; source: '--env' | 'options' }
  /** The CLI's --profile. */
  profile?: string
  /** The CLI's --config. */
  configFile?: string
  cwd?: string
  processEnv?: NodeJS.ProcessEnv
  log?: Logger
}

export class SessionCache {
  readonly #sessions = new Map<string, Promise<Session>>()

  constructor(readonly connector: EnvironmentConnector) {}

  /**
   * Loads config, selects and connects the environment. Failures are cached too, so a missing
   * login fails every test immediately instead of retrying sign-in for each one.
   */
  async get(request: SessionRequest = {}): Promise<Session> {
    const processEnv = request.processEnv ?? process.env
    const loaded = await this.config(request)
    const state = await readLocalState(loaded.root)
    const selection = selectEnvironment(loaded.config, {
      ...(request.env ? { explicit: request.env } : {}),
      env: processEnv,
      state,
    })
    const key = `${loaded.file}|${selection.name}|${request.profile ?? ''}`
    let session = this.#sessions.get(key)
    if (!session) {
      session = connect(this.connector, loaded, selection.name, request, processEnv)
      this.#sessions.set(key, session)
    }
    return session
  }

  /**
   * The config a session for this request uses, without connecting: for work that needs no AWS,
   * such as checking scenarios before signing in. It's the same object `get` puts in the session.
   */
  config(request: SessionRequest = {}): Promise<LoadedConfig> {
    return loadConfig({
      ...(request.cwd ? { cwd: request.cwd } : {}),
      ...(request.configFile ? { file: request.configFile } : {}),
      env: request.processEnv ?? process.env,
    })
  }

  clear(): void {
    this.#sessions.clear()
  }
}

async function connect(
  connector: EnvironmentConnector,
  loaded: LoadedConfig,
  name: string,
  request: SessionRequest,
  processEnv: NodeJS.ProcessEnv,
): Promise<Session> {
  const log = request.log ?? createLogger()
  const environment = resolveEnvironment(loaded.config, name, processEnv)
  const local = await readLocalOverrides(loaded.root)
  const profile = explicitProfile({
    ...(request.profile ? { flag: request.profile } : {}),
    env: processEnv,
    local,
    ...(environment.accountId ? { accountId: environment.accountId } : {}),
  })
  const connection = await connector.connect(environment, {
    ...(profile ? { profile } : {}),
    log,
    env: processEnv,
  })
  const owner = sanitizeOwner(processEnv.DYE_OWNER ?? local.owner ?? defaultOwner())
  const info: EnvInfo = {
    name,
    region: environment.region,
    accountId: connection.identity.account,
    localstack: environment.kind === 'localstack',
  }
  const adapters: AdapterSession = {
    account: connection.identity.account,
    partition: partitionOf(connection.identity.arn),
    // Emulators have no allowlist; their own account is the only one ARNs may name.
    allowedAccounts:
      environment.kind === 'aws' ? environment.allowedAccounts : [connection.identity.account],
    resolved: new Map(),
  }
  return { loaded, environment, connection, info, owner, log, adapters }
}

/** `dye  env=staging  account=…  role=…  via=…  region=…` (spec §5.3). */
export function formatBanner(session: Session): string {
  const { info, connection } = session
  return [
    'dye',
    `env=${info.name}`,
    `account=${info.accountId}`,
    `role=${connection.identity.principal}`,
    `via=${connection.via}`,
    `region=${info.region}`,
  ].join('  ')
}

/** Builds each `run.api.<name>` from config: base URL, headers and signing (spec §7.9). */
export function buildApis(config: DyeConfig, session: Session): Record<string, ApiClientSpec> {
  const ctx: EnvContext = { environment: session.info, vars: session.environment.vars }
  const apis: Record<string, ApiClientSpec> = {}
  for (const [name, api] of Object.entries(config.apis ?? {})) {
    const baseUrl = typeof api.baseUrl === 'function' ? api.baseUrl(ctx) : api.baseUrl
    const headers: HttpClientInit['headers'] =
      typeof api.headers === 'function'
        ? () => (api.headers as (c: EnvContext) => Record<string, string>)(ctx)
        : api.headers
    const sigv4 = api.sigv4 === true ? {} : api.sigv4 || undefined
    apis[name] = {
      baseUrl,
      ...(headers ? { headers } : {}),
      ...(sigv4 ? { sign: session.connection.createSigner(sigv4) } : {}),
      ...(api.timeout !== undefined
        ? { timeoutMs: parseDuration(api.timeout, `apis.${name}.timeout`) }
        : {}),
    }
  }
  return apis
}
