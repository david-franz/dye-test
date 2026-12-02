import { loadSharedConfigFiles } from '@smithy/shared-ini-file-loader'
import { DyeAuthError } from '../core/errors'

export interface AwsProfile {
  name: string
  accountId?: string
  roleName?: string
  /** The profile's default region, if it sets one. */
  region?: string
  /** Signs in through IAM Identity Center (SSO), so `aws sso login` applies. */
  sso: boolean
}

/** Profiles from `~/.aws/config` and `~/.aws/credentials` (or AWS_CONFIG_FILE etc.). */
export async function readProfiles(): Promise<AwsProfile[]> {
  const { configFile, credentialsFile } = await loadSharedConfigFiles({ ignoreCache: true })
  const profiles = new Map<string, AwsProfile>()
  for (const [name, values] of Object.entries(configFile)) {
    if (name.includes('.')) continue // sso-session.x, services.x
    const fromArn = parseRoleArn(values.role_arn)
    profiles.set(name, {
      name,
      ...(values.sso_account_id
        ? { accountId: values.sso_account_id }
        : fromArn.accountId
          ? { accountId: fromArn.accountId }
          : {}),
      ...(values.sso_role_name
        ? { roleName: values.sso_role_name }
        : fromArn.roleName
          ? { roleName: fromArn.roleName }
          : {}),
      ...(values.region ? { region: values.region } : {}),
      sso: Boolean(values.sso_session || values.sso_start_url),
    })
  }
  for (const name of Object.keys(credentialsFile)) {
    if (!profiles.has(name)) profiles.set(name, { name, sso: false })
  }
  return [...profiles.values()]
}

/**
 * Picks the profile for an account (spec §5.1 rule 4). One match wins. Several are narrowed by the
 * environment's `profile`, then `role`. None falls back to the environment's `profile` if it exists.
 */
export function chooseProfile(input: {
  environment: string
  accountId: string
  profiles: readonly AwsProfile[]
  preferProfile?: string
  preferRole?: string
}): { profile: AwsProfile; source: 'detected' | 'config' } {
  const { accountId, profiles } = input
  const matches = profiles.filter((p) => p.accountId === accountId)
  const localJson = `.dye/local.json: { "profiles": { "${accountId}": "<profile>" } }`

  if (matches.length === 1 && matches[0]) return { profile: matches[0], source: 'detected' }
  if (matches.length > 1) {
    const byName = matches.find((p) => p.name === input.preferProfile)
    if (byName) return { profile: byName, source: 'detected' }
    const byRole = input.preferRole ? matches.filter((p) => p.roleName === input.preferRole) : []
    if (byRole.length === 1 && byRole[0]) return { profile: byRole[0], source: 'detected' }
    const list = matches.map((p) => (p.roleName ? `${p.name} (${p.roleName})` : p.name)).join(', ')
    throw new DyeAuthError(
      `Several AWS profiles can reach account ${accountId} (environment "${input.environment}"): ${list}.`,
      { hint: `Set "role" on the environment in dye.config.ts, or choose one in ${localJson}` },
    )
  }
  const named = profiles.find((p) => p.name === input.preferProfile)
  if (named) return { profile: named, source: 'config' }
  throw new DyeAuthError(
    `No AWS profile found for account ${accountId} (environment "${input.environment}").`,
    { hint: `Run "aws configure sso" to add one, or name an existing profile in ${localJson}` },
  )
}

/** `arn:aws:iam::222222222222:role/path/TestRunner` → account and role name. */
export function parseRoleArn(arn: string | undefined): { accountId?: string; roleName?: string } {
  const match = arn?.match(/^arn:[^:]+:iam::(\d{12}):role\/(?:.*\/)?([^/]+)$/)
  if (!match?.[1] || !match[2]) return {}
  return { accountId: match[1], roleName: match[2] }
}
