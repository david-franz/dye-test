import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  hasEnvironmentCredentials,
  pickProfile,
  resolveCredentials,
} from '../../../src/aws/credentials'
import {
  type AwsProfile,
  chooseProfile,
  parseRoleArn,
  readProfiles,
} from '../../../src/aws/profiles'
import { DyeAuthError } from '../../../src/core/errors'
import { createLogger } from '../../../src/core/log'
import type { ResolvedEnvironment } from '../../../src/core/ports'
import { makeTempDir, type TempDir } from '../../helpers/temp'

const log = createLogger('silent')

const env = (overrides: Partial<ResolvedEnvironment> = {}): ResolvedEnvironment => ({
  name: 'dev',
  kind: 'aws',
  region: 'ap-southeast-2',
  accountId: '111111111111',
  vars: {},
  allowedAccounts: ['111111111111'],
  createTaps: false,
  ...overrides,
})

const PROFILES: AwsProfile[] = [
  { name: 'acme-dev', accountId: '111111111111', roleName: 'Developer', sso: true },
  { name: 'acme-staging-admin', accountId: '222222222222', roleName: 'Admin', sso: true },
  { name: 'acme-staging-ro', accountId: '222222222222', roleName: 'ReadOnly', sso: true },
  { name: 'personal', sso: false },
]

describe('readProfiles', () => {
  let dir: TempDir

  beforeEach(async () => {
    dir = await makeTempDir()
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    await dir.remove()
  })

  it('reads SSO and assume-role profiles, skipping sso-session sections', async () => {
    const config = await dir.write(
      'config',
      [
        '[sso-session acme]',
        'sso_start_url = https://acme.awsapps.com/start',
        '[profile dev]',
        'sso_session = acme',
        'sso_account_id = 111111111111',
        'sso_role_name = Developer',
        'region = ap-southeast-2',
        '[profile ci]',
        'role_arn = arn:aws:iam::222222222222:role/ci/TestRunner',
        'source_profile = default',
        '[default]',
        'region = us-east-1',
      ].join('\n'),
    )
    const credentials = await dir.write('credentials', '[static]\naws_access_key_id = AKID\n')
    vi.stubEnv('AWS_CONFIG_FILE', config)
    vi.stubEnv('AWS_SHARED_CREDENTIALS_FILE', credentials)
    const profiles = (await readProfiles()).sort((a, b) => a.name.localeCompare(b.name))
    expect(profiles).toEqual([
      { name: 'ci', accountId: '222222222222', roleName: 'TestRunner', sso: false },
      { name: 'default', region: 'us-east-1', sso: false },
      {
        name: 'dev',
        accountId: '111111111111',
        roleName: 'Developer',
        region: 'ap-southeast-2',
        sso: true,
      },
      { name: 'static', sso: false },
    ])
  })
})

describe('chooseProfile', () => {
  const choose = (accountId: string, extra: { preferProfile?: string; preferRole?: string } = {}) =>
    chooseProfile({ environment: 'staging', accountId, profiles: PROFILES, ...extra })

  it('picks the only profile for the account', () => {
    expect(choose('111111111111')).toEqual({ profile: PROFILES[0], source: 'detected' })
  })

  it('breaks ties by profile name, then role', () => {
    expect(choose('222222222222', { preferProfile: 'acme-staging-ro' }).profile.name).toBe(
      'acme-staging-ro',
    )
    expect(choose('222222222222', { preferRole: 'Admin' }).profile.name).toBe('acme-staging-admin')
  })

  it('lists the candidates when it cannot choose', () => {
    expect(() => choose('222222222222')).toThrow(DyeAuthError)
    expect(() => choose('222222222222')).toThrow(
      'Several AWS profiles can reach account 222222222222 (environment "staging"): acme-staging-admin (Admin), acme-staging-ro (ReadOnly).',
    )
    expect(() => choose('222222222222')).toThrow('{ "profiles": { "222222222222": "<profile>" } }')
  })

  it('falls back to the configured profile name, then explains', () => {
    expect(choose('333333333333', { preferProfile: 'personal' })).toEqual({
      profile: PROFILES[3],
      source: 'config',
    })
    expect(() => choose('333333333333')).toThrow('No AWS profile found for account 333333333333')
    expect(() => choose('333333333333')).toThrow('aws configure sso')
  })
})

describe('resolveCredentials', () => {
  const load = async () => PROFILES

  it('uses static test credentials for emulators', async () => {
    const result = await resolveCredentials(
      env({ kind: 'localstack', endpoint: 'http://localhost:4566' }),
      { log },
      load,
    )
    expect(result.via).toBe('localstack')
    expect(result.credentials).toEqual({ accessKeyId: 'test', secretAccessKey: 'test' })
  })

  it('takes static keys from the environment it was given, not process.env', async () => {
    const result = await resolveCredentials(
      env(),
      {
        log,
        env: {
          AWS_ACCESS_KEY_ID: 'AKID',
          AWS_SECRET_ACCESS_KEY: 'secret',
          AWS_SESSION_TOKEN: 'tok',
        },
      },
      load,
    )
    expect(result).toEqual({
      credentials: { accessKeyId: 'AKID', secretAccessKey: 'secret', sessionToken: 'tok' },
      via: 'environment credentials',
    })
  })

  it('uses credentials from the environment first (the CI path)', async () => {
    const result = await resolveCredentials(
      env(),
      { log, env: { AWS_WEB_IDENTITY_TOKEN_FILE: '/token' } },
      load,
    )
    expect(result.via).toBe('environment credentials')
    expect(result.profile).toBeUndefined()
  })

  it('uses an explicit profile, labelled with where it came from', async () => {
    const result = await resolveCredentials(
      env(),
      { log, env: {}, profile: { name: 'acme-dev', source: 'DYE_PROFILE' } },
      load,
    )
    expect(result.via).toBe('profile:acme-dev (DYE_PROFILE)')
    expect(result.profile?.sso).toBe(true)
  })

  it('detects the profile for the account', async () => {
    const result = await resolveCredentials(env(), { log, env: {} }, load)
    expect(result.via).toBe('profile:acme-dev (detected)')
  })

  it('uses the environment role to choose between profiles', async () => {
    const result = await pickProfile(
      env({ accountId: '222222222222', role: 'ReadOnly' }),
      { log },
      load,
    )
    expect(result.profile.name).toBe('acme-staging-ro')
  })
})

describe('helpers', () => {
  it('spots environment credentials', () => {
    expect(hasEnvironmentCredentials({})).toBe(false)
    expect(hasEnvironmentCredentials({ AWS_ACCESS_KEY_ID: 'x' })).toBe(true)
    expect(hasEnvironmentCredentials({ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2' })).toBe(true)
    expect(hasEnvironmentCredentials({ AWS_PROFILE: 'dev' })).toBe(false)
  })

  it('parses role ARNs', () => {
    expect(parseRoleArn('arn:aws:iam::222222222222:role/path/to/Runner')).toEqual({
      accountId: '222222222222',
      roleName: 'Runner',
    })
    expect(parseRoleArn('arn:aws:iam::222222222222:user/me')).toEqual({})
    expect(parseRoleArn(undefined)).toEqual({})
  })
})
