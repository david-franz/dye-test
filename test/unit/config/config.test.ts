import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  explicitProfile,
  LOCALSTACK_DEFAULT_ENDPOINT,
  resolveEnvironment,
  selectEnvironment,
} from '../../../src/core/config/environment'
import { clearConfigCache, findConfigFile, loadConfig } from '../../../src/core/config/load'
import { readLocalOverrides, readLocalState, writeLocalState } from '../../../src/core/config/local'
import { type DyeConfig, parseConfig } from '../../../src/core/config/schema'
import { DyeConfigError } from '../../../src/core/errors'
import { BASIC_CONFIG, configSource, makeTempDir, type TempDir } from '../../helpers/temp'

const valid = (overrides: Partial<DyeConfig> = {}) =>
  ({ ...BASIC_CONFIG, ...overrides }) as DyeConfig

describe('parseConfig', () => {
  it('accepts a valid config', () => {
    expect(parseConfig(valid(), 'dye.config.ts')).toEqual(valid())
  })

  it.each([
    [
      'a real AWS environment without an account',
      valid({ environments: { dev: { region: 'ap-southeast-2' } } }),
      'environments.dev.accountId: is required for a real AWS environment',
    ],
    [
      'an account missing from allowedAccounts',
      valid({ allowedAccounts: [] }),
      'environments.dev.accountId: 111111111111 must also be listed in allowedAccounts',
    ],
    [
      'both localstack and endpoint',
      valid({ environments: { x: { region: 'r', localstack: true, endpoint: 'http://e:1' } } }),
      'environments.x: set either localstack or endpoint, not both',
    ],
    [
      'an unknown default environment',
      valid({ defaultEnvironment: 'prod' }),
      'defaultEnvironment: "prod" isn\'t one of the environments (local, dev)',
    ],
    [
      'a bad account id',
      valid({ allowedAccounts: ['123'] }),
      'allowedAccounts.0: must be a 12-digit AWS account id',
    ],
    [
      'a bad duration',
      valid({ defaults: { within: '10 seconds' } }),
      'defaults.within: must be a duration',
    ],
    ['an unknown key', { ...valid(), extra: true }, 'Unrecognized key'],
    [
      'no environments',
      valid({ environments: {} }),
      'environments: needs at least one environment',
    ],
  ])('names the field for %s', (_label, value, message) => {
    expect(() => parseConfig(value, '/repo/dye.config.ts')).toThrow(DyeConfigError)
    expect(() => parseConfig(value, '/repo/dye.config.ts')).toThrow(message)
    expect(() => parseConfig(value, '/repo/dye.config.ts')).toThrow(
      "/repo/dye.config.ts isn't valid:",
    )
  })
})

describe('finding and loading the config', () => {
  let dir: TempDir

  beforeEach(async () => {
    dir = await makeTempDir()
    clearConfigCache()
  })
  afterEach(async () => {
    await dir.remove()
  })

  it('finds dye.config.ts in a parent folder and loads TypeScript', async () => {
    const file = await dir.write('dye.config.ts', configSource(BASIC_CONFIG))
    await dir.write('packages/app/.keep', '')
    const loaded = await loadConfig({ cwd: `${dir.path}/packages/app`, env: {} })
    expect(loaded.file).toBe(file)
    expect(loaded.root).toBe(dir.path)
    expect(loaded.config.defaultEnvironment).toBe('local')
  })

  it('uses DYE_CONFIG, relative to the working directory', async () => {
    const file = await dir.write('config/custom.ts', configSource(BASIC_CONFIG))
    expect(findConfigFile({ cwd: dir.path, env: { DYE_CONFIG: 'config/custom.ts' } })).toBe(file)
  })

  it('explains when there is no config', () => {
    expect(() => findConfigFile({ cwd: dir.path, env: {} })).toThrow(/No dye.config.ts found/)
    expect(() => findConfigFile({ cwd: dir.path, env: { DYE_CONFIG: 'nope.ts' } })).toThrow(
      /doesn't exist/,
    )
  })

  it('reports syntax errors and invalid configs with the file name', async () => {
    const broken = await dir.write('a/dye.config.ts', 'export default {')
    await expect(loadConfig({ file: broken })).rejects.toThrow(`Couldn't load ${broken}`)
    const invalid = await dir.write('b/dye.config.ts', configSource({ environments: {} }))
    await expect(loadConfig({ file: invalid })).rejects.toThrow(`${invalid} isn't valid`)
  })
})

describe('.dye/ files', () => {
  let dir: TempDir

  beforeEach(async () => {
    dir = await makeTempDir()
  })
  afterEach(async () => {
    await dir.remove()
  })

  it('reads empty defaults, and round-trips the state', async () => {
    expect(await readLocalState(dir.path)).toEqual({})
    expect(await readLocalOverrides(dir.path)).toEqual({})
    await writeLocalState(dir.path, { environment: 'dev' })
    expect(await readLocalState(dir.path)).toEqual({ environment: 'dev' })
  })

  it('only allows personal settings in local.json', async () => {
    await dir.write(
      '.dye/local.json',
      JSON.stringify({ owner: 'me', profiles: { '111111111111': 'acme-dev' } }),
    )
    expect(await readLocalOverrides(dir.path)).toEqual({
      owner: 'me',
      profiles: { '111111111111': 'acme-dev' },
    })
    await dir.write('.dye/local.json', JSON.stringify({ defaults: { within: '1s' } }))
    await expect(readLocalOverrides(dir.path)).rejects.toThrow(
      /Only personal settings go in .dye\/local.json/,
    )
  })
})

describe('selectEnvironment', () => {
  const config = valid()

  it('prefers explicit, then DYE_ENV, then state, then the default', () => {
    const state = { environment: 'dev' }
    expect(
      selectEnvironment(config, {
        explicit: { name: 'dev', source: '--env' },
        env: { DYE_ENV: 'local' },
      }),
    ).toEqual({ name: 'dev', source: '--env' })
    expect(
      selectEnvironment(config, { env: { DYE_ENV: 'dev' }, state: { environment: 'local' } }),
    ).toEqual({ name: 'dev', source: 'DYE_ENV' })
    expect(selectEnvironment(config, { env: {}, state })).toEqual({
      name: 'dev',
      source: '.dye/state.json',
    })
    expect(selectEnvironment(config, { env: {} })).toEqual({
      name: 'local',
      source: 'defaultEnvironment',
    })
  })

  it('explains unknown and missing environments', () => {
    expect(() => selectEnvironment(config, { env: { DYE_ENV: 'prod' } })).toThrow(
      'Environment "prod" (from DYE_ENV) isn\'t in the config. Environments: local, dev.',
    )
    const noDefault = valid({ defaultEnvironment: undefined })
    expect(() => selectEnvironment(noDefault, { env: {} })).toThrow(/No environment selected/)
  })
})

describe('resolveEnvironment', () => {
  it('resolves the LocalStack endpoint from config, then AWS_ENDPOINT_URL, then localhost', () => {
    const config = valid({
      environments: {
        a: { region: 'us-east-1', localstack: true },
        b: { region: 'us-east-1', localstack: { endpoint: 'http://ls:4566' } },
      },
    })
    expect(resolveEnvironment(config, 'a', {})).toMatchObject({
      kind: 'localstack',
      endpoint: LOCALSTACK_DEFAULT_ENDPOINT,
      emulatorAccountId: '000000000000',
    })
    expect(
      resolveEnvironment(config, 'a', { AWS_ENDPOINT_URL: 'http://localstack:4566' }).endpoint,
    ).toBe('http://localstack:4566')
    expect(resolveEnvironment(config, 'b', { AWS_ENDPOINT_URL: 'http://ignored' }).endpoint).toBe(
      'http://ls:4566',
    )
  })

  it('keeps real AWS environments free of endpoints', () => {
    expect(
      resolveEnvironment(valid(), 'dev', { AWS_ENDPOINT_URL: 'http://localstack:4566' }),
    ).toEqual({
      name: 'dev',
      kind: 'aws',
      region: 'ap-southeast-2',
      accountId: '111111111111',
      vars: { stage: 'dev' },
      allowedAccounts: ['111111111111'],
      createTaps: false,
    })
  })

  it('creates nothing unless the environment sets createTaps', () => {
    expect(resolveEnvironment(valid(), 'dev').createTaps).toBe(false)
    const dev = { region: 'ap-southeast-2', accountId: '111111111111', createTaps: true }
    expect(resolveEnvironment(valid({ environments: { dev } }), 'dev').createTaps).toBe(true)
  })
})

describe('explicitProfile', () => {
  it('prefers --profile, then DYE_PROFILE, then .dye/local.json for the account', () => {
    const local = { profiles: { '111111111111': 'from-local' } }
    expect(
      explicitProfile({ flag: 'f', env: { DYE_PROFILE: 'e' }, local, accountId: '111111111111' }),
    ).toEqual({ name: 'f', source: '--profile' })
    expect(
      explicitProfile({ env: { DYE_PROFILE: 'e' }, local, accountId: '111111111111' }),
    ).toEqual({ name: 'e', source: 'DYE_PROFILE' })
    expect(explicitProfile({ env: {}, local, accountId: '111111111111' })).toEqual({
      name: 'from-local',
      source: '.dye/local.json',
    })
    expect(explicitProfile({ env: {}, local, accountId: '222222222222' })).toBeUndefined()
  })
})
