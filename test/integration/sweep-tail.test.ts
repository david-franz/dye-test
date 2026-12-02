// M3 step 4 against LocalStack: dye sweep removes stale taps and orphaned subscriptions and
// replays dead runs' ledgers; dye tail prints what reaches a topic.

import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { HeadObjectCommand } from '@aws-sdk/client-s3'
import { ListSubscriptionsByTopicCommand, PublishCommand } from '@aws-sdk/client-sns'
import { DeleteQueueCommand, ListQueuesCommand, TagQueueCommand } from '@aws-sdk/client-sqs'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { awsConnector } from '../../src/aws/connect'
import { s3 } from '../../src/aws/index'
import { awsReplayer } from '../../src/aws/replay'
import { snsTapAdapter } from '../../src/aws/sns/tap'
import { TAP_ADAPTERS } from '../../src/aws/taps'
import { clearConfigCache } from '../../src/core/config/load'
import { executeRun } from '../../src/core/run/run'
import { type Session, SessionCache } from '../../src/core/session'
import { type SweepDeps, sweep } from '../../src/core/sweep'
import { createTapHost, tapHostContext } from '../../src/core/taps/session'
import { spawnChild } from '../helpers/children'
import { endpoint, localstackResources, plain, REGION } from '../helpers/localstack'
import { configSource, makeTempDir, type TempDir } from '../helpers/temp'

const ROOT = join(import.meta.dirname, '..', '..')
const res = localstackResources('sweep')
const me = `me${randomBytes(3).toString('hex')}`
const other = `ot${randomBytes(3).toString('hex')}`
let dir: TempDir
let configFile: string
let topics: Record<'stale' | 'fresh' | 'orphan' | 'theirs' | 'tail', { name: string; arn: string }>
let bucket: string

beforeAll(async () => {
  const [stale, fresh, orphan, theirs, tailed] = await Promise.all(
    ['stale', 'fresh', 'orphan', 'theirs', 'tail'].map((n) => res.topic(n)),
  )
  topics = {
    stale: stale as never,
    fresh: fresh as never,
    orphan: orphan as never,
    theirs: theirs as never,
    tail: tailed as never,
  }
  bucket = await res.bucket('uploads')
  dir = await makeTempDir()
  clearConfigCache()
  await dir.write(
    'flows/orders.ts',
    `import { defineFlow } from ${JSON.stringify(join(ROOT, 'src/core/flow'))}
import { sns } from ${JSON.stringify(join(ROOT, 'src/aws/index'))}
export const orders = defineFlow('orders', {
  checkpoints: { events: sns.topic(${JSON.stringify(topics.orphan.name)}, { correlate: '$.body.id' }) },
})
`,
  )
  configFile = await dir.write(
    'dye.config.ts',
    configSource({
      environments: { local: { region: REGION, localstack: { endpoint }, createTaps: true } },
      defaultEnvironment: 'local',
      allowedAccounts: [],
      flows: ['flows/*.ts'],
      taps: { warmup: '300ms' },
    }),
  )
  vi.stubEnv('DYE_CONFIG', configFile)
  vi.stubEnv('DYE_ENV', '')
  vi.stubEnv('DYE_CACHE_DIR', dir.path)
}, 60_000)

afterAll(async () => {
  vi.unstubAllEnvs()
  await res.destroy()
  for (const owner of [me, other]) {
    const { QueueUrls = [] } = await plain.sqs.send(
      new ListQueuesCommand({ QueueNamePrefix: `dyetest-${owner}-` }),
    )
    for (const url of QueueUrls) await plain.sqs.send(new DeleteQueueCommand({ QueueUrl: url }))
  }
  await dir.remove()
})

const sessionFor = (owner: string) =>
  new SessionCache(awsConnector).get({
    configFile,
    processEnv: { ...process.env, DYE_OWNER: owner, DYE_CACHE_DIR: dir.path },
  })

const deps: () => SweepDeps = () => ({
  tapAdapters: Object.values(TAP_ADAPTERS),
  replayer: awsReplayer,
  env: { DYE_CACHE_DIR: dir.path },
})

/** Opens and releases a tap, as a finished test process would; returns its queue URL. */
async function leaveTap(session: Session, topicArn: string, idleMs: number): Promise<string> {
  const host = createTapHost(session, { env: { DYE_CACHE_DIR: dir.path } })
  const target = await snsTapAdapter.resolve(tapHostContext(session), topicArn)
  await host.open(snsTapAdapter, { service: 'sns', target, options: {} })
  await host.close()
  const { QueueUrls = [] } = await plain.sqs.send(
    new ListQueuesCommand({ QueueNamePrefix: `dyetest-${session.owner}-` }),
  )
  const subs = await subscriptionsOn(topicArn)
  const url = QueueUrls.find((u) =>
    subs.some((s) => s.Endpoint?.endsWith(u.split('/').at(-1) ?? '')),
  )
  if (!url) throw new Error(`no tap queue for ${topicArn}`)
  await plain.sqs.send(
    new TagQueueCommand({
      QueueUrl: url,
      Tags: { 'dye-test:heartbeat': new Date(Date.now() - idleMs).toISOString() },
    }),
  )
  return url
}

const subscriptionsOn = async (topicArn: string) =>
  (await plain.sns.send(new ListSubscriptionsByTopicCommand({ TopicArn: topicArn })))
    .Subscriptions ?? []

const queueExists = async (url: string) => {
  const name = url.split('/').at(-1) ?? ''
  const { QueueUrls = [] } = await plain.sqs.send(new ListQueuesCommand({ QueueNamePrefix: name }))
  return QueueUrls.includes(url)
}

describe('dye sweep', () => {
  it("removes your stale taps and orphaned subscriptions, and leaves fresh ones and others'", async () => {
    const mine = await sessionFor(me)
    const theirs = await sessionFor(other)
    const stale = await leaveTap(mine, topics.stale.arn, 3 * 3_600_000)
    const fresh = await leaveTap(mine, topics.fresh.arn, 60_000)
    const others = await leaveTap(theirs, topics.theirs.arn, 3 * 3_600_000)
    const orphaned = await leaveTap(mine, topics.orphan.arn, 0)
    await plain.sqs.send(new DeleteQueueCommand({ QueueUrl: orphaned }))

    const dry = await sweep(mine, deps(), { dryRun: true, tapsOnly: true })
    expect(dry.taps.map((a) => a.status)).toEqual(['would remove', 'would remove'])
    expect(await queueExists(stale)).toBe(true)

    const report = await sweep(mine, deps(), { tapsOnly: true })
    expect(report.taps.map((a) => [a.kind, a.status])).toEqual([
      ['tap', 'removed'],
      ['subscription', 'removed'],
    ])
    expect(await queueExists(stale)).toBe(false)
    expect(await subscriptionsOn(topics.stale.arn)).toEqual([])
    expect(await subscriptionsOn(topics.orphan.arn)).toEqual([])
    expect(await queueExists(fresh)).toBe(true)
    expect(await queueExists(others)).toBe(true)

    await sweep(mine, deps(), { tapsOnly: true, allOwners: true, olderThanMs: 3_600_000 })
    expect(await queueExists(others)).toBe(false)
    expect(await queueExists(fresh)).toBe(true)
  })

  it('replays the ledger of a run that died', async () => {
    const session = await sessionFor(me)
    const ledgerDir = join(dir.path, '.dye', 'ledger')
    // A zero cleanup budget skips every cleanup, leaving the ledger as a dead process would.
    const { value: key } = await executeRun(
      {
        name: 'crashed',
        owner: me,
        environment: session.info,
        awsConfig: session.connection.awsConfig,
        adapterSession: session.adapters,
        ledgerDir,
        cleanupTimeout: 0,
      },
      async (run) => {
        await run.put(s3.bucket(bucket), 'x', { key: `crash/${run.dye}` })
        return `crash/${run.dye}`
      },
    )
    const report = await sweep(session, deps(), { ledgerOnly: true, olderThanMs: 0 })
    expect(report.ledgers.map((l) => l.status)).toEqual(['replayed'])
    const head = await plain.s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key })).then(
      () => 200,
      (e: { $metadata?: { httpStatusCode?: number } }) => e.$metadata?.httpStatusCode,
    )
    expect(head).toBe(404)
  })
})

describe('dye tail', () => {
  it('prints messages published to a topic as they arrive', async () => {
    const child = spawnChild(
      process.execPath,
      [
        '--import',
        'jiti/register',
        'src/cli/index.ts',
        'tail',
        `sns://${topics.tail.name}`,
        '--count',
        '2',
        '--format',
        'json',
      ],
      {
        cwd: ROOT,
        env: { ...process.env, DYE_CONFIG: configFile, DYE_OWNER: me, DYE_CACHE_DIR: dir.path },
      },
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
    expect(stderr).toContain('watching sns ')
    for (const n of [1, 2]) {
      await plain.sns.send(
        new PublishCommand({ TopicArn: topics.tail.arn, Message: JSON.stringify({ n }) }),
      )
    }
    expect(await exited).toBe(0)
    const lines = stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    // A standard topic and queue don't keep order (spec §9.7), so compare as a set.
    expect(lines.map((l) => l.body).sort((a, b) => a.n - b.n)).toEqual([{ n: 1 }, { n: 2 }])
    expect(stderr).toMatch(/^dye {2}env=local/)
  }, 60_000)
})
