// M4 step 5 against LocalStack: with ledger.s3, a run's ledger is copied to S3 as it goes, and a
// process on another machine (here: another project folder, with no local ledger) sweeps what a
// crashed run left behind.

import { join } from 'node:path'
import { GetObjectCommand, HeadObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { awsConnector } from '../../src/aws/connect'
import { s3 } from '../../src/aws/index'
import { awsReplayer } from '../../src/aws/replay'
import { TAP_ADAPTERS } from '../../src/aws/taps'
import { clearConfigCache } from '../../src/core/config/load'
import { createLogger } from '../../src/core/log'
import { executeRun } from '../../src/core/run/run'
import { runInitFor } from '../../src/core/runs'
import { type Session, SessionCache } from '../../src/core/session'
import { sweep } from '../../src/core/sweep'
import { endpoint, localstackResources, plain, REGION } from '../helpers/localstack'
import { configSource, makeTempDir, type TempDir } from '../helpers/temp'

const res = localstackResources('s3ledger')
let ciJob: TempDir
let nextJob: TempDir
let data: string
let ledgerBucket: string
const PREFIX = 'ci/ledger'

beforeAll(async () => {
  ;[data, ledgerBucket] = await Promise.all([res.bucket('uploads'), res.bucket('ledger')])
  ciJob = await makeTempDir()
  nextJob = await makeTempDir()
  const config = configSource({
    environments: { local: { region: REGION, localstack: { endpoint } } },
    defaultEnvironment: 'local',
    allowedAccounts: [],
    ledger: { s3: { bucket: ledgerBucket, prefix: PREFIX } },
  })
  await ciJob.write('dye.config.ts', config)
  await nextJob.write('dye.config.ts', config)
}, 60_000)

afterAll(async () => {
  await ciJob?.remove()
  await nextJob?.remove()
  await res.destroy()
})

async function sessionIn(dir: TempDir): Promise<Session> {
  clearConfigCache()
  return new SessionCache(awsConnector).get({
    configFile: join(dir.path, 'dye.config.ts'),
    processEnv: { DYE_OWNER: 'ci', DYE_CACHE_DIR: dir.path },
    log: createLogger('silent'),
  })
}

const status = (bucket: string, key: string) =>
  plain.s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key })).then(
    () => 200,
    (e: { $metadata?: { httpStatusCode?: number } }) => e.$metadata?.httpStatusCode,
  )

const ledgerKeys = async () =>
  ((await plain.s3.send(new ListObjectsV2Command({ Bucket: ledgerBucket }))).Contents ?? []).map(
    (o) => o.Key,
  )

describe('the S3 ledger', () => {
  it('is removed when a run finishes clean', async () => {
    const session = await sessionIn(ciJob)
    const { report } = await executeRun(runInitFor(session, { name: 'clean' }), async (run) => {
      await run.put(s3.bucket(data), 'x', { key: `clean/${run.dye}` })
      // While the run is going, its ledger is in S3.
      expect(await ledgerKeys()).toContain(`${PREFIX}/${run.id}.json`)
    })
    expect(report.status).toBe('passed')
    expect(await ledgerKeys()).toEqual([])
  })

  it("lets the next CI job replay a crashed job's cleanups", async () => {
    const crashed = await sessionIn(ciJob)
    // A zero cleanup budget skips every cleanup, leaving the ledgers as a killed job would.
    const { value: key, report } = await executeRun(
      { ...runInitFor(crashed, { name: 'crashed' }), cleanupTimeout: 0 },
      async (run) => {
        await run.put(s3.bucket(data), 'x', { key: `crash/${run.dye}` })
        return `crash/${run.dye}`
      },
    )
    expect(await status(data, key)).toBe(200)
    const ledgerKey = `${PREFIX}/${report.runId}.json`
    expect(await ledgerKeys()).toEqual([ledgerKey])
    const document = JSON.parse(
      (await (
        await plain.s3.send(new GetObjectCommand({ Bucket: ledgerBucket, Key: ledgerKey }))
      ).Body?.transformToString()) ?? '{}',
    )
    expect(document).toMatchObject({ version: 1, runId: report.runId, done: [] })
    expect(document.entries).toHaveLength(1)

    // The next job has no local ledger: only S3 knows about the crashed run.
    const next = await sessionIn(nextJob)
    const result = await sweep(
      next,
      { tapAdapters: Object.values(TAP_ADAPTERS), replayer: awsReplayer },
      { ledgerOnly: true, olderThanMs: 0 },
    )
    expect(result.ledgers.map((l) => [l.runId, l.status, l.file])).toEqual([
      [report.runId, 'replayed', `s3://${ledgerBucket}/${ledgerKey}`],
    ])
    expect(await status(data, key)).toBe(404)
    expect(await ledgerKeys()).toEqual([])
  })
})
