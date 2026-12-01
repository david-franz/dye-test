import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearConfigCache } from '../../../src/core/config/load'
import { createDye } from '../../../src/core/dye'
import { DyeNotReadyError } from '../../../src/core/errors'
import { ensureReady, formatReadyResult, runReadiness } from '../../../src/core/ready'
import { SessionCache } from '../../../src/core/session'
import { globalSetup } from '../../../src/integrations/global-setup'
import { fakeConnector } from '../../helpers/fake-connector'
import { type StubServer, startStubServer } from '../../helpers/stub-server'
import { configSource, makeTempDir, type TempDir } from '../../helpers/temp'

let stub: StubServer
let dir: TempDir
let versionCalls = 0
let deployedCommit = 'old'

beforeAll(async () => {
  stub = await startStubServer({
    'GET /version': () => {
      versionCalls++
      return versionCalls < 3
        ? { status: 503, body: 'starting' }
        : { body: { commit: deployedCommit } }
    },
  })
})
afterAll(async () => {
  await stub.close()
})

async function useConfig(ready: string) {
  const config = {
    environments: { local: { region: 'us-east-1', localstack: true } },
    defaultEnvironment: 'local',
    allowedAccounts: [],
  }
  const extra = `
config.apis = { inventory: { baseUrl: ${JSON.stringify(stub.url)} } }
config.sweep = { auto: 'off' }
;(config.environments as any).local.ready = ${ready}`
  vi.stubEnv('DYE_CONFIG', await dir.write('dye.config.ts', configSource(config, extra)))
}

beforeEach(async () => {
  dir = await makeTempDir()
  clearConfigCache()
  versionCalls = 0
  deployedCommit = 'abc123'
  vi.stubEnv('DYE_ENV', '')
  vi.stubEnv('DYE_SKIP_READY', '')
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await dir.remove()
})

describe('readiness checks', () => {
  it('poll a request until the expected response, at a fixed interval', async () => {
    await useConfig(
      `[{ name: 'inventory runs abc123', call: 'GET /version', api: 'inventory', interval: '10ms', within: '5s', expect: { status: 200, body: { commit: 'abc123' } } }]`,
    )
    const session = await new SessionCache(fakeConnector()).get()
    const results = await runReadiness(session)
    expect(results).toEqual([
      { name: 'inventory runs abc123', attempts: 3, durationMs: expect.any(Number) },
    ])
    expect(
      formatReadyResult({ name: 'inventory runs abc123', attempts: 3, durationMs: 42_000 }),
    ).toBe('ready: inventory runs abc123 ✓ 42s (3 tries)')
  })

  it('fail with DyeNotReadyError, naming the check and the last mismatch', async () => {
    deployedCommit = 'old'
    await useConfig(
      `[{ name: 'inventory runs abc123', call: 'GET /version', api: 'inventory', interval: '10ms', within: '100ms', expect: { body: { commit: 'abc123' } } }]`,
    )
    const session = await new SessionCache(fakeConnector()).get()
    const error = (await runReadiness(session).catch((e: unknown) => e)) as Error
    expect(error).toBeInstanceOf(DyeNotReadyError)
    expect(error.message).toMatch(
      /^Environment "local" isn't ready: "inventory runs abc123" didn't pass within 100ms \(\d+ tries\)\./,
    )
    expect(error.message).toContain('last error: body.commit: expected "abc123", got "old"')
    expect(error.message).toContain('DYE_SKIP_READY=1')
  })

  it('accept a check function', async () => {
    await useConfig(
      `[{ name: 'custom', interval: '10ms', check: async ({ api }: any) => { const r = await api.inventory.get('/version'); if (r.status !== 200) throw new Error('not yet') } }]`,
    )
    const session = await new SessionCache(fakeConnector()).get()
    expect((await runReadiness(session))[0]?.attempts).toBe(3)
  })

  it('run once per session, and can be skipped', async () => {
    await useConfig(
      `[{ name: 'up', call: 'GET /version', api: 'inventory', interval: '10ms', expect: { status: 200 } }]`,
    )
    const session = await new SessionCache(fakeConnector()).get()
    await ensureReady(session)
    await ensureReady(session)
    expect(versionCalls).toBe(3)
    const fresh = await new SessionCache(fakeConnector()).get()
    expect(await ensureReady(fresh, { env: { DYE_SKIP_READY: '1' } })).toEqual([])
    expect(versionCalls).toBe(3)
  })

  it('run before dye.run starts the test', async () => {
    deployedCommit = 'old'
    await useConfig(
      `[{ name: 'new version', call: 'GET /version', api: 'inventory', interval: '10ms', within: '50ms', expect: { body: { commit: 'abc123' } } }]`,
    )
    const body = vi.fn()
    await expect(createDye(fakeConnector()).run(body)).rejects.toThrow(DyeNotReadyError)
    expect(body).not.toHaveBeenCalled()
  })
})

describe('globalSetup', () => {
  it('prints the banner and readiness results once', async () => {
    await useConfig(
      `[{ name: 'up', call: 'GET /version', api: 'inventory', interval: '10ms', expect: { status: 200 } }]`,
    )
    const out: string[] = []
    const env: NodeJS.ProcessEnv = { ...process.env, DYE_SKIP_READY: '' }
    const teardown = await globalSetup({
      connector: fakeConnector(),
      write: (t) => out.push(t),
      env,
    })
    expect(out).toHaveLength(1)
    expect(out[0]).toMatch(
      /^dye {2}env=local {2}account=000000000000 {2}role=Developer {2}via=localstack {2}region=us-east-1\nready: up ✓ \d+ms \(3 tries\)$/,
    )
    expect(JSON.parse(env.DYE_TEST_BROKER ?? '{}')).toMatchObject({
      environment: 'local',
      account: '000000000000',
    })
    await teardown()
    expect(env.DYE_TEST_BROKER).toBeUndefined()
  })
})
