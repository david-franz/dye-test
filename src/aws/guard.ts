import { GetCallerIdentityCommand, type STSClient } from '@aws-sdk/client-sts'
import { DyeAuthError, DyeGuardError } from '../core/errors'
import type { Identity, ResolvedEnvironment } from '../core/ports'
import type { ResolvedCredentials } from './credentials'

/**
 * The account guard (spec §5.3). Calls GetCallerIdentity, which is the first and only AWS call
 * allowed before it passes (hard rule R1), then checks the account.
 */
export async function verifyIdentity(
  environment: ResolvedEnvironment,
  sts: STSClient,
  credentials: ResolvedCredentials,
): Promise<Identity> {
  let account: string | undefined
  let arn: string | undefined
  try {
    const result = await sts.send(new GetCallerIdentityCommand({}))
    account = result.Account
    arn = result.Arn
  } catch (error) {
    throw explainIdentityFailure(error, environment, credentials)
  }
  if (!account || !arn) {
    throw new DyeGuardError(
      `GetCallerIdentity didn't return an account for environment "${environment.name}".`,
    )
  }

  const identity = { account, arn, principal: principalFromArn(arn) }
  const who = `${arn} (via ${credentials.via})`

  if (environment.kind === 'aws') {
    if (account !== environment.accountId) {
      throw new DyeGuardError(
        `Environment "${environment.name}" expects account ${environment.accountId}, but the credentials are for account ${account}: ${who}. dye-test won't continue.`,
        {
          hint: credentials.profile
            ? 'Check which profile is being used, or pass --profile.'
            : undefined,
        },
      )
    }
    if (!environment.allowedAccounts.includes(account)) {
      throw new DyeGuardError(
        `Account ${account} isn't in allowedAccounts. dye-test won't continue.`,
      )
    }
  } else if (environment.emulatorAccountId && account !== environment.emulatorAccountId) {
    throw new DyeGuardError(
      `Environment "${environment.name}" (${environment.kind} at ${environment.endpoint}) reported account ${account}, expected ${environment.emulatorAccountId}. dye-test won't continue.`,
    )
  }
  return identity
}

/** Checks that an ARN belongs to an allowed account. ARNs without an account (S3) pass. */
export function assertArnAllowed(arn: string, allowedAccounts: readonly string[]): void {
  const parts = arn.split(':')
  if (parts[0] !== 'arn' || parts.length < 6) {
    throw new DyeGuardError(`"${arn}" isn't an ARN.`)
  }
  const account = parts[4]
  if (account && !allowedAccounts.includes(account)) {
    throw new DyeGuardError(`${arn} is in account ${account}, which isn't in allowedAccounts.`)
  }
}

/** `arn:aws:sts::111:assumed-role/TestRunner/session` → `TestRunner`; users keep `user/name`. */
export function principalFromArn(arn: string): string {
  const resource = arn.split(':').slice(5).join(':')
  const assumed = resource.match(/^assumed-role\/([^/]+)/)
  if (assumed?.[1]) return assumed[1]
  return resource || arn
}

function explainIdentityFailure(
  error: unknown,
  environment: ResolvedEnvironment,
  credentials: ResolvedCredentials,
): Error {
  const err = error as Error & { name?: string; code?: string; cause?: { code?: string } }
  const message = err?.message ?? String(error)
  const credentialError = ['CredentialsProviderError', 'TokenProviderError'].includes(
    err?.name ?? '',
  )
  const login = `Run: npx dye login ${environment.name}`

  if (credentialError && /sso|token/i.test(message) && credentials.profile) {
    return new DyeAuthError(
      `AWS SSO session for profile "${credentials.profile.name}" has expired or isn't signed in.`,
      { hint: login, cause: error },
    )
  }
  if (credentialError || /credential/i.test(message)) {
    return new DyeAuthError(
      `Couldn't get AWS credentials for environment "${environment.name}" (via ${credentials.via}): ${message}`,
      { ...(credentials.profile?.sso ? { hint: login } : {}), cause: error },
    )
  }
  const unreachable = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN/.test(
    `${err?.code ?? ''} ${err?.cause?.code ?? ''} ${message}`,
  )
  if (environment.kind === 'localstack' && unreachable) {
    return new DyeGuardError(`LocalStack isn't reachable at ${environment.endpoint}.`, {
      hint: 'Start it (for example "docker compose up -d"), or set AWS_ENDPOINT_URL to where it runs.',
      cause: error,
    })
  }
  return new DyeGuardError(
    `Couldn't check the AWS account for environment "${environment.name}": ${message}`,
    { cause: error },
  )
}
