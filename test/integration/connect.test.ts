import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { awsConnector } from '../../src/aws/connect'
import { createProgram } from '../../src/cli/program'
import { resolveEnvironment } from '../../src/core/config/environment'
import { clearConfigCache } from '../../src/core/config/load'
import { createDye } from '../../src/core/dye'
import { DyeGuardError } from '../../src/core/errors'
import { createLogger } from '../../src/core/log'
import { configSource, makeTempDir, type TempDir } from '../helpers/temp'

const endpoint = process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566'
const log = createLogger('silent')

const CONFIG = {
  environments: {
    local: { region: 'us-east-1', localstack: { endpoint }, vars: { stage: 'local' } },
    wrongAccount: { region: 'us-east-1', localstack: { endpoint, accountId: '123456789012' } },
    dev: { region: 'ap-southeast-2', accountId: '111111111111' },
  },
  defaultEnvironment: 'local',
  allowedAccounts: ['111111111111'],
}

let dir: TempDir
let file: string

beforeEach(async () => {
  dir = await makeTempDir()
  clearConfigCache()
  file = await dir.write('dye.config.ts', configSource(CONFIG))
  vi.stubEnv('DYE_CONFIG', file)
  vi.stubEnv('DYE_ENV', '')
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await dir.remove()
})

describe('against LocalStack', () => {
  it('connects and passes the account guard', async () => {
    const environment = resolveEnvironment(CONFIG, 'local', {})
    const connection = await awsConnector.connect(environment, { env: {}, log })
    expect(connection.identity.account).toBe('000000000000')
    expect(connection.via).toBe('localstack')
  })

  it('refuses when LocalStack reports an unexpected account', async () => {
    const environment = resolveEnvironment(CONFIG, 'wrongAccount', {})
    await expect(awsConnector.connect(environment, { env: {}, log })).rejects.toThrow(DyeGuardError)
  })

  it('runs a test through dye.run', async () => {
    const dye = createDye(awsConnector)
    const result = await dye.run((run) => ({
      env: run.environment,
      endpoint: run.aws.config.endpoint,
    }))
    expect(result.value).toEqual({
      env: { name: 'local', region: 'us-east-1', accountId: '000000000000', localstack: true },
      endpoint,
    })
  })

  it('prints the banner from dye env', async () => {
    const out: string[] = []
    let code = 0
    const program = createProgram({
      io: {
        out: (t) => out.push(t),
        err: (t) => out.push(t),
        setExitCode: (c) => {
          code = c
        },
      },
    }).exitOverride()
    await program.parseAsync(['node', 'dye', 'env'])
    expect(out).toEqual([
      `dye  env=local  account=000000000000  role=root  via=localstack  region=us-east-1`,
    ])
    expect(code).toBe(0)
  })

  it('never sends a real-AWS run to AWS_ENDPOINT_URL, even when LocalStack is there', async () => {
    // LocalStack accepts any credentials, so if the guard reached it, it would pass.
    // Failing proves the request went to real AWS (or nowhere), not to the configured endpoint.
    const environment = resolveEnvironment(CONFIG, 'dev', {})
    const error = await awsConnector
      .connect(environment, {
        env: {
          AWS_ACCESS_KEY_ID: 'test',
          AWS_SECRET_ACCESS_KEY: 'test',
          AWS_ENDPOINT_URL: endpoint,
        },
        log,
      })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).not.toContain('000000000000')
  })
})
