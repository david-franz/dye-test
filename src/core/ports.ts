// Interfaces src/core needs and src/aws implements. src/index.ts connects the two (spec §3.1).

import type { RequestSigner } from '../http/client'
import type { Logger } from './log'

export type Vars = Record<string, unknown>

/** What a test can know about the environment it's running against. */
export interface EnvInfo {
  name: string
  region: string
  /** The account the guard confirmed (LocalStack: `000000000000`). */
  accountId: string
  localstack: boolean
}

/** A config environment after selection and defaults, ready to connect to (spec §4, §5). */
export interface ResolvedEnvironment {
  name: string
  kind: 'aws' | 'localstack' | 'endpoint'
  region: string
  /** Required for real AWS. Optional for emulators. */
  accountId?: string
  /** LocalStack or custom emulator endpoint. */
  endpoint?: string
  /** Account an emulator is expected to report. LocalStack: `000000000000`. */
  emulatorAccountId?: string
  /** Preferred profile name, when the team standardises names (spec §5.1). */
  profile?: string
  /** Preferred role name, used to choose between several matching profiles. */
  role?: string
  vars: Vars
  allowedAccounts: readonly string[]
}

/** A profile chosen explicitly, and where it came from (for the banner). */
export interface ExplicitProfile {
  name: string
  source: '--profile' | 'DYE_PROFILE' | '.dye/local.json'
}

export interface ConnectOptions {
  profile?: ExplicitProfile
  log: Logger
  env?: NodeJS.ProcessEnv
}

export interface Identity {
  account: string
  arn: string
  /** Role or user name, from the ARN. */
  principal: string
}

/** The result of connecting: verified identity, plus what runs need to talk to the environment. */
export interface Connection {
  identity: Identity
  /** How credentials were found, e.g. `profile:acme-dev (detected)`. */
  via: string
  /** Config for any AWS SDK v3 client: `new XClient(run.aws.config)`. */
  awsConfig: Record<string, unknown>
  createSigner(options?: { service?: string; region?: string }): RequestSigner
}

export interface EnvironmentConnector {
  /** Resolves credentials and runs the account guard (spec §5). Throws DyeAuthError or DyeGuardError. */
  connect(environment: ResolvedEnvironment, options: ConnectOptions): Promise<Connection>
  /** The SSO profile `dye login` should sign in to, without calling AWS. */
  loginProfile(
    environment: ResolvedEnvironment,
    options: ConnectOptions,
  ): Promise<{ profile: string; via: string; sso: boolean }>
}
