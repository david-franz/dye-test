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
  /**
   * Whether dye-test may create its own tap resources here: SQS queues, SNS subscriptions,
   * EventBridge rules. Off unless the environment sets `createTaps: true` (spec §1.4 R9).
   */
  createTaps: boolean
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
  /** The shared ledger (spec §11.2), for config `ledger.s3`. Absent: no shared ledger. */
  createLedgerStore?(settings: { bucket: string; prefix: string }): SharedLedgerStore
}

/**
 * Where runs' ledgers are copied so that a later process, such as the next CI job, can sweep what a
 * crashed one left behind (spec §11.2). One document per run, replaced as the run goes.
 */
export interface SharedLedgerStore {
  /** For messages: `s3://bucket/prefix/`. */
  readonly location: string
  write(runId: string, body: string): Promise<void>
  remove(runId: string): Promise<void>
  /** Every stored ledger. */
  list(): Promise<{ runId: string; body: string }[]>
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
