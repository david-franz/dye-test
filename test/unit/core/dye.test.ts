import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearConfigCache } from '../../../src/core/config/load'
import { createDye, currentTestName } from '../../../src/core/dye'
import { DyeAuthError } from '../../../src/core/errors'
import { defineFlow } from '../../../src/core/flow'
import { fakeConnector } from '../../helpers/fake-connector'
import { type StubServer, startStubServer } from '../../helpers/stub-server'
import { BASIC_CONFIG, configSource, makeTempDir, type TempDir } from '../../helpers/temp'

let stub: StubServer
let dir: TempDir

beforeAll(async () => {
  stub = await startStubServer({
    'GET /skus/:id': (req) => ({ body: { id: req.params.id, headers: req.headers } }),
  })
})
afterAll(async () => {
  await stub.close()
})

beforeEach(async () => {
  dir = await makeTempDir()
  clearConfigCache()
  const config = {
    ...BASIC_CONFIG,
    environments: {
      ...BASIC_CONFIG.environments,
      local: {
        ...BASIC_CONFIG.environments.local,
        vars: { stage: 'local', inventoryApi: stub.url },
      },
    },
    defaults: { within: '5s' },
  }
  const apis = `
config.apis = {
  inventory: { baseUrl: ({ vars }: any) => vars.inventoryApi, headers: { 'x-team': 'orders' } },
  signed: { baseUrl: ${JSON.stringify(stub.url)}, sigv4: { service: 'lambda' } },
}`
  const file = await dir.write('dye.config.ts', configSource(config, apis))
  vi.stubEnv('DYE_CONFIG', file)
  vi.stubEnv('DYE_ENV', '')
  vi.stubEnv('DYE_PROFILE', '')
  vi.stubEnv('DYE_OWNER', 'Tester')
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await dir.remove()
})

describe('dye.run', () => {
  it('connects the default environment and gives the run its settings', async () => {
    const connector = fakeConnector()
    const dye = createDye(connector)
    const result = await dye.run(async (run) => {
      expect(run.environment).toEqual({
        name: 'local',
        region: 'us-east-1',
        accountId: '000000000000',
        localstack: true,
      })
      expect(run.vars).toEqual({ stage: 'local', inventoryApi: stub.url })
      expect(run.aws.config).toEqual({ region: 'us-east-1', endpoint: 'http://localhost:4566' })
      return run.id
    })
    expect(result.value).toMatch(/^tester-/)
    expect(result.report.environment).toBe('local')
    expect(connector.connect).toHaveBeenCalledOnce()
    expect(connector.connect.mock.calls[0]?.[0]).toMatchObject({
      name: 'local',
      kind: 'localstack',
    })
  })

  it('names the run after the current test', async () => {
    const dye = createDye(fakeConnector())
    const result = await dye.run((run) => run.name)
    expect(result.value).toBe(currentTestName())
    expect(result.value).toContain('names the run after the current test')
    const named = await dye.run((run) => run.name, { name: 'custom' })
    expect(named.value).toBe('custom')
  })

  it('accepts a flow first', async () => {
    const dye = createDye(fakeConnector())
    const orders = defineFlow('orders')
    const result = await dye.run(orders, (run) => run.dye, { dyes: { order: { format: 'uuid' } } })
    expect(result.value).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('builds API clients from config, with headers and signing', async () => {
    const dye = createDye(fakeConnector())
    await dye.run(async (run) => {
      const plain = await run.api.inventory?.get('/skus/1')
      expect(plain?.body.headers).toMatchObject({ 'x-team': 'orders', 'x-dye-test-run': run.id })
      const signed = await run.api.signed?.get('/skus/2')
      expect(signed?.body.headers['x-fake-signature']).toBe('lambda GET /skus/2')
    })
  })

  it('selects the environment from options, then DYE_ENV', async () => {
    const connector = fakeConnector()
    const dye = createDye(connector)
    await dye.run((run) => expect(run.environment.name).toBe('dev'), { env: 'dev' })
    vi.stubEnv('DYE_ENV', 'dev')
    await dye.run((run) => expect(run.environment.accountId).toBe('111111111111'))
    expect(connector.connect).toHaveBeenCalledOnce() // same environment, cached
  })

  it('applies config defaults', async () => {
    const dye = createDye(fakeConnector())
    const started = Date.now()
    const error = await dye
      .run((run) =>
        run.eventually(
          'never',
          () => {
            throw new Error('no')
          },
          { interval: '1s' },
        ),
      )
      .catch((e: unknown) => e as Error)
    expect((error as Error).message).toContain('still failing after 5s')
    expect(Date.now() - started).toBeGreaterThanOrEqual(4_900)
  }, 10_000)

  it('writes a JSON report for passing and failing runs when report.dir is set', async () => {
    clearConfigCache()
    const file = await dir.write(
      'dye.config.ts',
      configSource({ ...BASIC_CONFIG, report: { dir: 'reports', payloads: 'none' } }),
    )
    vi.stubEnv('DYE_CONFIG', file)
    const dye = createDye(fakeConnector())
    const passed = await dye.run(() => 'ok', { name: 'passes' })
    const failed = await dye
      .run(
        () => {
          throw new Error('broken')
        },
        { name: 'fails' },
      )
      .catch((e: unknown) => e as Error)
    expect(failed).toBeInstanceOf(Error)

    const read = async (runId: string) =>
      JSON.parse(await readFile(join(dir.path, 'reports', `${runId}.json`), 'utf8'))
    expect(await read(passed.report.runId)).toMatchObject({
      version: 1,
      name: 'passes',
      status: 'passed',
      account: '000000000000',
    })
    const files = await readdir(join(dir.path, 'reports'))
    expect(files).toHaveLength(2)
    const other = files.find((f) => f !== `${passed.report.runId}.json`) as string
    expect(await read(other.replace(/\.json$/, ''))).toMatchObject({
      name: 'fails',
      status: 'failed',
      error: { message: expect.stringContaining('broken') },
    })
  })

  it('writes no report without report.dir', async () => {
    const dye = createDye(fakeConnector())
    await dye.run(() => {})
    expect(await readdir(dir.path)).toEqual(['dye.config.ts'])
  })

  it('fails every run fast once connecting has failed', async () => {
    const connector = fakeConnector({
      fail: new DyeAuthError('AWS SSO session for profile "x" has expired'),
    })
    const dye = createDye(connector)
    await expect(dye.run(() => {})).rejects.toThrow(DyeAuthError)
    await expect(dye.run(() => {})).rejects.toThrow('has expired')
    expect(connector.connect).toHaveBeenCalledOnce()
  })
})
