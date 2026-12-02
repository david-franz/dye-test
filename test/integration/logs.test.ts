// M5 step 3 against LocalStack: a log group as a checkpoint, read-only. The "service" here is the
// test writing lines to a log group, as a Lambda would.
//
// LocalStack 4.14 ignores FilterLogEvents' filterPattern and returns every line, so these tests
// also prove the tap host's own correlation, which never depends on the filter (spec §9.8).

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { awsConnector } from '../../src/aws/connect'
import { logs } from '../../src/aws/index'
import { clearConfigCache } from '../../src/core/config/load'
import { createLogger } from '../../src/core/log'
import { SessionCache } from '../../src/core/session'
import { DyeAssertionError, DyeTimeoutError, dye } from '../../src/index'
import { runScenario } from '../../src/yaml/interpret'
import { loadScenario } from '../../src/yaml/load'
import { recordAwsCommands } from '../helpers/aws-recorder'
import { spawnChild } from '../helpers/children'
import { endpoint, localstackResources, REGION } from '../helpers/localstack'
import { configSource, makeTempDir, type TempDir } from '../helpers/temp'

const ROOT = new URL('../..', import.meta.url).pathname
const res = localstackResources('logs')
let dir: TempDir
let configFile: string
let group: Awaited<ReturnType<typeof res.logGroup>>

beforeAll(async () => {
  group = await res.logGroup('reserve-stock')
  dir = await makeTempDir()
  clearConfigCache()
  // No createTaps: reading logs creates nothing.
  const config = {
    environments: { local: { region: REGION, localstack: { endpoint }, vars: { group: '' } } },
    defaultEnvironment: 'local',
    allowedAccounts: [],
    taps: { logsPollInterval: '200ms' },
  }
  config.environments.local.vars.group = group.name
  configFile = await dir.write('dye.config.ts', configSource(config))
  vi.stubEnv('DYE_CONFIG', configFile)
  vi.stubEnv('DYE_ENV', '')
}, 60_000)

afterAll(async () => {
  vi.unstubAllEnvs()
  await dir.remove()
  await res.destroy()
})

const failure = async (promise: Promise<unknown>) =>
  (await promise.catch((e: unknown) => e)) as Error

describe('reach on a log group', () => {
  it('finds the dye anywhere in a text line, with the line’s own time', async () => {
    const recorder = recordAwsCommands()
    const checkpoint = logs.group(group.name)
    const { value } = await dye.run(async (run) => {
      await run.tap(checkpoint)
      await group.write(
        '2026-12-02T00:00:00.000Z\treq-1\tINFO\tunrelated',
        `2026-12-02T00:00:00.000Z\treq-2\tINFO\treserved stock for order ${run.dye}`,
      )
      return { seen: await run.reach(checkpoint, { within: '20s' }), dye: run.dye }
    })
    recorder.stop()
    expect(value.seen.body).toBe(`reserved stock for order ${value.dye}`)
    expect(value.seen.meta).toMatchObject({ logGroup: group.name, logStream: 'app' })
    expect(value.seen.at).toMatchObject({ clock: 'aws', source: 'log event timestamp' })
    // Read-only: nothing but FilterLogEvents, and the account check when the session connects.
    expect(new Set(recorder.names().filter((name) => name !== 'sts:GetCallerIdentity'))).toEqual(
      new Set(['logs:FilterLogEvents']),
    )
  })

  it('reads a structured line by path, and matches on it', async () => {
    const checkpoint = logs.group(group.name, { correlate: '$.body.orderId' })
    const { value } = await dye.run(async (run) => {
      await run.tap(checkpoint)
      await group.write(
        JSON.stringify({ level: 'INFO', orderId: run.dye, stage: 'received' }),
        JSON.stringify({ level: 'INFO', orderId: run.dye, stage: 'reserved' }),
      )
      return run.reach(checkpoint, { match: { body: { stage: 'reserved' } }, within: '20s' })
    })
    expect(value.body).toMatchObject({ stage: 'reserved' })
  })

  it('finds a line logged before the reach began', async () => {
    const checkpoint = logs.group(group.name)
    const { value } = await dye.run(async (run) => {
      await group.write(`early line for ${run.dye}`)
      await new Promise((resolve) => setTimeout(resolve, 500))
      return run.reach(checkpoint, { within: '20s' })
    })
    expect(String(value.body)).toMatch(/^early line for dye-/)
  })

  it('says what it saw when the dye never appears', async () => {
    const error = await failure(
      dye.run(async (run) => {
        await group.write('nothing to see')
        await run.reach(logs.group(group.name), { within: '2s' })
      }),
    )
    expect(error).toBeInstanceOf(DyeTimeoutError)
    expect(error.message).toMatch(/0 contained the dye/)
  })
})

describe('never on a log group', () => {
  it('passes when no line carries the dye, and fails when one does', async () => {
    const checkpoint = logs.group(group.name)
    await dye.run(async (run) => {
      await run.tap(checkpoint)
      await group.write('someone else’s order')
      await run.never(checkpoint, { within: '1s' })
    })
    const error = await failure(
      dye.run(async (run) => {
        await run.tap(checkpoint)
        await group.write(`alert for ${run.dye}`)
        await run.never(checkpoint, { within: '3s' })
      }),
    )
    expect(error).toBeInstanceOf(DyeAssertionError)
  })
})

describe('a YAML scenario', () => {
  it('reaches logs://, by contains and by path', async () => {
    const session = await new SessionCache(awsConnector).get({
      configFile,
      log: createLogger('silent'),
    })
    const file = await dir.write(
      'scenarios/logs.dye.yaml',
      `name: logged
steps:
  - id: logged
    aws:
      service: cloudwatch-logs
      command: PutLogEvents
      input:
        logGroupName: \${vars.group}
        logStreamName: app
        logEvents:
          - timestamp: \${vars.now}
            message: '{"orderId":"\${dye}","stage":"reserved"}'
  - id: seen
    reach: logs://\${vars.group}
    within: 20s
  - id: structured
    reach: logs://\${vars.group}
    correlate: $.body.orderId
    match: { body: { stage: reserved } }
    within: 20s
`,
    )
    const result = await runScenario(session, await loadScenario(file), {
      printTrace: 'failures',
      vars: { now: Date.now() },
    })
    if (result.status !== 'passed') throw result.error
  })
})

describe('dye tail', () => {
  it('prints lines as they reach a log group', async () => {
    const child = spawnChild(
      process.execPath,
      [
        '--import',
        'jiti/register',
        'src/cli/index.ts',
        'tail',
        `logs://${group.name}`,
        '--count',
        '1',
        '--grep',
        'tail-check',
        '--format',
        'json',
      ],
      { cwd: ROOT, env: { ...process.env, DYE_CONFIG: configFile } },
    )
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    const watching = new Promise<void>((resolve) => {
      child.stderr.on('data', (chunk) => {
        stderr += chunk
        if (stderr.includes('watching')) resolve()
      })
    })
    const exited = new Promise<number | null>((resolve) => child.on('exit', resolve))
    await Promise.race([watching, exited])
    expect(stderr).toContain(`watching logs ${group.name}`)
    await group.write('{"msg":"tail-check"}')
    expect(await exited).toBe(0)
    expect(JSON.parse(stdout.trim()).body).toEqual({ msg: 'tail-check' })
  }, 60_000)
})
