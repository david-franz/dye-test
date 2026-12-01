// M2 step 3 against LocalStack: dye-test never overwrites data, deletes exactly what it wrote, and
// a dead run's writes can be replayed from the ledger.

import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { GetItemCommand, PutItemCommand } from '@aws-sdk/client-dynamodb'
import {
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { awsConnector } from '../../src/aws/connect'
import { dynamodb, s3 } from '../../src/aws/index'
import { awsReplayer } from '../../src/aws/replay'
import { createAdapterContext } from '../../src/core/adapters'
import { readLedgers, replayLedger } from '../../src/core/cleanup/ledger'
import { clearConfigCache } from '../../src/core/config/load'
import { DyeGuardError, DyeTimeoutError } from '../../src/core/errors'
import { createLogger } from '../../src/core/log'
import { executeRun } from '../../src/core/run/run'
import { SessionCache } from '../../src/core/session'
import { systemClock } from '../../src/core/time/clock'
import { dye } from '../../src/index'
import { endpoint, localstackResources, plain, REGION } from '../helpers/localstack'
import { configSource, makeTempDir, type TempDir } from '../helpers/temp'

const res = localstackResources('cleanup')
let dir: TempDir
let bucket: string
let versioned: string
let table: string
let composite: string

beforeAll(async () => {
  ;[bucket, versioned, table, composite] = await Promise.all([
    res.bucket('uploads'),
    res.bucket('archive', { versioned: true }),
    res.table('orders', { pk: 'id' }),
    res.table('lines', { pk: 'pk', sk: 'sk' }),
  ])
  dir = await makeTempDir()
  clearConfigCache()
  const config = {
    environments: { local: { region: REGION, localstack: { endpoint } } },
    defaultEnvironment: 'local',
    allowedAccounts: [],
  }
  vi.stubEnv('DYE_CONFIG', await dir.write('dye.config.ts', configSource(config)))
  vi.stubEnv('DYE_ENV', '')
}, 60_000)

afterAll(async () => {
  vi.unstubAllEnvs()
  await dir.remove()
  await res.destroy()
})

const status = (promise: Promise<unknown>) =>
  promise.then(
    () => 200,
    (e: { $metadata?: { httpStatusCode?: number } }) => e.$metadata?.httpStatusCode,
  )
const objectStatus = (b: string, key: string) =>
  status(plain.s3.send(new HeadObjectCommand({ Bucket: b, Key: key })))
const item = async (t: string, key: Record<string, { S: string }>) =>
  (await plain.dynamodb.send(new GetItemCommand({ TableName: t, Key: key }))).Item

describe('cleanup', () => {
  const uploads = () => s3.bucket(bucket, { key: ({ dye }) => `incoming/${dye}.json` })

  it('deletes what a passing run wrote', async () => {
    const { value: written } = await dye.run(async (run) => {
      await run.put(uploads(), { orderId: run.dye })
      await run.put(dynamodb.table(table), { id: run.dye })
      expect(await objectStatus(bucket, `incoming/${run.dye}.json`)).toBe(200)
      return run.dye
    })
    expect(await objectStatus(bucket, `incoming/${written}.json`)).toBe(404)
    expect(await item(table, { id: { S: written } })).toBeUndefined()
    expect(await readdir(join(dir.path, '.dye', 'ledger')).catch(() => [])).toEqual([])
  })

  it('deletes what a failing run wrote', async () => {
    let written = ''
    await expect(
      dye.run(async (run) => {
        written = run.dye
        await run.put(uploads(), 'x')
        await run.put(dynamodb.table(table), { id: run.dye })
        throw new Error('the test failed')
      }),
    ).rejects.toThrow('the test failed')
    expect(await objectStatus(bucket, `incoming/${written}.json`)).toBe(404)
    expect(await item(table, { id: { S: written } })).toBeUndefined()
  })

  it('deletes what a timed-out run wrote', async () => {
    let written = ''
    await expect(
      dye.run(
        async (run) => {
          written = run.dye
          await run.put(uploads(), 'x')
          await run.sleep('30s')
        },
        { timeout: '2s' },
      ),
    ).rejects.toThrow(DyeTimeoutError)
    expect(await objectStatus(bucket, `incoming/${written}.json`)).toBe(404)
  })

  it('leaves no version or delete marker in a versioned bucket', async () => {
    const { value: key } = await dye.run(async (run) => {
      const put = await run.put(s3.bucket(versioned), 'x', { key: `v/${run.dye}` })
      expect(put.meta.versionId).toEqual(expect.any(String))
      return `v/${run.dye}`
    })
    const listing = await plain.s3.send(
      new ListObjectVersionsCommand({ Bucket: versioned, Prefix: key }),
    )
    expect(listing.Versions ?? []).toEqual([])
    expect(listing.DeleteMarkers ?? []).toEqual([])
  })

  it('deletes items by their full key', async () => {
    const { value: pk } = await dye.run(async (run) => {
      const put = await run.put(dynamodb.table(composite), { pk: run.dye, sk: 'line#1', qty: 1 })
      expect(put.meta.key).toEqual({ pk: run.dye, sk: 'line#1' })
      return run.dye
    })
    expect(await item(composite, { pk: { S: pk }, sk: { S: 'line#1' } })).toBeUndefined()
  })
})

describe('never overwriting', () => {
  it('refuses to replace an object, and leaves it as it was', async () => {
    await plain.s3.send(
      new PutObjectCommand({ Bucket: bucket, Key: 'existing.json', Body: 'application data' }),
    )
    await expect(
      dye.run((run) => run.put(s3.bucket(bucket), 'test data', { key: 'existing.json' })),
    ).rejects.toThrow(DyeGuardError)
    const object = await plain.s3.send(
      new GetObjectCommand({ Bucket: bucket, Key: 'existing.json' }),
    )
    expect(await object.Body?.transformToString()).toBe('application data')
  })

  it('refuses to replace an item, and leaves it as it was', async () => {
    await plain.dynamodb.send(
      new PutItemCommand({
        TableName: table,
        Item: { id: { S: 'existing' }, owner: { S: 'app' } },
      }),
    )
    const error = (await dye
      .run((run) => run.put(dynamodb.table(table), { id: 'existing', owner: 'test' }))
      .catch((e: unknown) => e)) as Error
    expect(error).toBeInstanceOf(DyeGuardError)
    expect(error.message).toContain('already has an item with key {"id":"existing"}')
    expect(await item(table, { id: { S: 'existing' } })).toEqual({
      id: { S: 'existing' },
      owner: { S: 'app' },
    })
  })
})

describe('after a crash', () => {
  it('replays the ledger to delete what the dead run wrote', async () => {
    const session = await new SessionCache(awsConnector).get()
    const log = createLogger('silent')
    const ledgerDir = join(dir.path, 'crash-ledger')
    // A zero cleanup budget skips every cleanup, leaving the ledger as a dead process would.
    const { value: written } = await executeRun(
      {
        name: 'crashed',
        owner: 'tester',
        environment: session.info,
        awsConfig: session.connection.awsConfig,
        adapterSession: session.adapters,
        ledgerDir,
        cleanupTimeout: 0,
        log,
      },
      async (run) => {
        await run.put(s3.bucket(bucket), 'x', { key: `crash/${run.dye}` })
        await run.put(dynamodb.table(table), { id: run.dye })
        return run.dye
      },
    )
    expect(await objectStatus(bucket, `crash/${written}`)).toBe(200)
    expect(await item(table, { id: { S: written } })).toBeDefined()

    const [ledger] = await readLedgers(ledgerDir)
    expect(ledger?.pending.map((e) => e.name)).toEqual(['s3.DeleteObject', 'dynamodb.DeleteItem'])
    const ctx = createAdapterContext({
      environment: session.info,
      vars: {},
      awsConfig: session.connection.awsConfig,
      session: session.adapters,
      log,
      clock: systemClock,
    })
    const results = await replayLedger(ledger as NonNullable<typeof ledger>, {
      aws: awsReplayer(ctx),
    })
    expect(results.map((r) => [r.entry.name, r.status])).toEqual([
      ['dynamodb.DeleteItem', 'ok'],
      ['s3.DeleteObject', 'ok'],
    ])
    expect(await objectStatus(bucket, `crash/${written}`)).toBe(404)
    expect(await item(table, { id: { S: written } })).toBeUndefined()
    expect(await readdir(ledgerDir)).toEqual([])
  })
})
