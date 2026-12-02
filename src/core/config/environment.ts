import { DyeConfigError } from '../errors'
import type { ExplicitProfile, ResolvedEnvironment } from '../ports'
import type { LocalOverrides, LocalState } from './local'
import type { DyeConfig } from './schema'

export const LOCALSTACK_DEFAULT_ENDPOINT = 'http://localhost:4566'
export const LOCALSTACK_ACCOUNT = '000000000000'

export interface EnvironmentSelection {
  name: string
  source: '--env' | 'options' | 'DYE_ENV' | '.dye/state.json' | 'defaultEnvironment'
}

/** Picks the environment: explicit, then DYE_ENV, then `.dye/state.json`, then the default (spec §4.3). */
export function selectEnvironment(
  config: DyeConfig,
  input: {
    explicit?: { name: string; source: '--env' | 'options' }
    env?: NodeJS.ProcessEnv
    state?: LocalState
  },
): EnvironmentSelection {
  const env = input.env ?? process.env
  const candidates: (EnvironmentSelection | undefined)[] = [
    input.explicit ? { name: input.explicit.name, source: input.explicit.source } : undefined,
    env.DYE_ENV ? { name: env.DYE_ENV, source: 'DYE_ENV' } : undefined,
    input.state?.environment
      ? { name: input.state.environment, source: '.dye/state.json' }
      : undefined,
    config.defaultEnvironment
      ? { name: config.defaultEnvironment, source: 'defaultEnvironment' }
      : undefined,
  ]
  const names = Object.keys(config.environments)
  const chosen = candidates.find((c) => c !== undefined)
  if (!chosen) {
    throw new DyeConfigError(`No environment selected. Environments: ${names.join(', ')}.`, {
      hint: 'Pass --env <name>, set DYE_ENV, run "dye env use <name>", or set defaultEnvironment.',
    })
  }
  if (!names.includes(chosen.name)) {
    throw new DyeConfigError(
      `Environment "${chosen.name}" (from ${chosen.source}) isn't in the config. Environments: ${names.join(', ')}.`,
    )
  }
  return chosen
}

/** Applies defaults to one environment: kind, emulator endpoint and account (spec §5.1). */
export function resolveEnvironment(
  config: DyeConfig,
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedEnvironment {
  const raw = config.environments[name]
  if (!raw) throw new DyeConfigError(`Environment "${name}" isn't in the config.`)
  const base = {
    name,
    region: raw.region,
    vars: raw.vars ?? {},
    allowedAccounts: config.allowedAccounts,
    createTaps: raw.createTaps ?? false,
    ...(raw.accountId ? { accountId: raw.accountId } : {}),
    ...(raw.profile ? { profile: raw.profile } : {}),
    ...(raw.role ? { role: raw.role } : {}),
  }
  if (raw.localstack) {
    const options = typeof raw.localstack === 'object' ? raw.localstack : {}
    return {
      ...base,
      kind: 'localstack',
      endpoint: options.endpoint ?? env.AWS_ENDPOINT_URL ?? LOCALSTACK_DEFAULT_ENDPOINT,
      emulatorAccountId: options.accountId ?? raw.accountId ?? LOCALSTACK_ACCOUNT,
    }
  }
  if (raw.endpoint) {
    return {
      ...base,
      kind: 'endpoint',
      endpoint: raw.endpoint,
      ...(raw.accountId ? { emulatorAccountId: raw.accountId } : {}),
    }
  }
  return { ...base, kind: 'aws' }
}

/** `--profile`, then `DYE_PROFILE`, then `.dye/local.json` for this account (spec §5.1 rule 3). */
export function explicitProfile(input: {
  flag?: string
  env?: NodeJS.ProcessEnv
  local?: LocalOverrides
  accountId?: string
}): ExplicitProfile | undefined {
  if (input.flag) return { name: input.flag, source: '--profile' }
  const fromEnv = (input.env ?? process.env).DYE_PROFILE
  if (fromEnv) return { name: fromEnv, source: 'DYE_PROFILE' }
  const fromLocal = input.accountId ? input.local?.profiles?.[input.accountId] : undefined
  return fromLocal ? { name: fromLocal, source: '.dye/local.json' } : undefined
}
