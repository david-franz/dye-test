import { fromIni, fromNodeProviderChain } from '@aws-sdk/credential-providers'
import type { AwsCredentialIdentity, AwsCredentialIdentityProvider } from '@smithy/types'
import type { ConnectOptions, ResolvedEnvironment } from '../core/ports'
import { type AwsProfile, chooseProfile, readProfiles } from './profiles'

export const EMULATOR_CREDENTIALS: AwsCredentialIdentity = {
  accessKeyId: 'test',
  secretAccessKey: 'test',
}

export interface ResolvedCredentials {
  credentials: AwsCredentialIdentity | AwsCredentialIdentityProvider
  /** For the banner, e.g. `profile:acme-dev (detected)`. */
  via: string
  profile?: AwsProfile
}

/** Credentials already in the process environment: the CI path (spec §5.1 rule 2). */
export function hasEnvironmentCredentials(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    env.AWS_ACCESS_KEY_ID ||
      env.AWS_WEB_IDENTITY_TOKEN_FILE ||
      env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ||
      env.AWS_CONTAINER_CREDENTIALS_FULL_URI,
  )
}

/** Applies the credential rules in spec §5.1, first match wins. Doesn't call AWS. */
export async function resolveCredentials(
  environment: ResolvedEnvironment,
  options: ConnectOptions,
  load: () => Promise<AwsProfile[]> = readProfiles,
): Promise<ResolvedCredentials> {
  const env = options.env ?? process.env
  if (environment.kind !== 'aws') {
    return { credentials: EMULATOR_CREDENTIALS, via: environment.kind }
  }
  if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) {
    // Read from the environment we were given, not process.env, so callers control it exactly.
    return {
      credentials: {
        accessKeyId: env.AWS_ACCESS_KEY_ID,
        secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
        ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}),
      },
      via: 'environment credentials',
    }
  }
  if (hasEnvironmentCredentials(env)) {
    // Web identity (CI OIDC) and container credentials refresh themselves; the SDK chain handles them.
    return { credentials: fromNodeProviderChain(), via: 'environment credentials' }
  }
  const profile = await pickProfile(environment, options, load)
  return {
    credentials: fromIni({ profile: profile.profile.name, ignoreCache: true }),
    via: `profile:${profile.profile.name} (${profile.source})`,
    profile: profile.profile,
  }
}

/** The profile rules alone (3 and 4), also used by `dye login`. */
export async function pickProfile(
  environment: ResolvedEnvironment,
  options: ConnectOptions,
  load: () => Promise<AwsProfile[]> = readProfiles,
): Promise<{ profile: AwsProfile; source: string }> {
  const profiles = await load()
  if (options.profile) {
    const known = profiles.find((p) => p.name === options.profile?.name)
    return {
      profile: known ?? { name: options.profile.name, sso: false },
      source: options.profile.source,
    }
  }
  return chooseProfile({
    environment: environment.name,
    accountId: environment.accountId ?? '',
    profiles,
    ...(environment.profile ? { preferProfile: environment.profile } : {}),
    ...(environment.role ? { preferRole: environment.role } : {}),
  })
}
