// The M3 exit check (docs/plans/m3.md), against LocalStack:
// - two test processes tap one topic at the same time, and both pass;
// - a run killed mid-way is cleaned up by `dye sweep`;
// - `dye tail` shows live messages;
// - Vitest workers share one tap through the broker, in the forks and threads pools.
//
// The "application" runs in this process: it reads order-events through its own queue and
// publishes a reservation to inventory-events for each order. dye-test never touches its code.

import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { HeadObjectCommand } from '@aws-sdk/client-s3'
import { ListSubscriptionsByTopicCommand, PublishCommand } from '@aws-sdk/client-sns'
import {
  DeleteMessageCommand,
  DeleteQueueCommand,
  ListQueuesCommand,
  ReceiveMessageCommand,
} from '@aws-sdk/client-sqs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnChild } from '../helpers/children'
import { endpoint, localstackResources, plain, REGION } from '../helpers/localstack'
import { configSource, makeTempDir, type TempDir } from '../helpers/temp'

const ROOT = join(import.meta.dirname, '..', '..')
const res = localstackResources('m3exit')
const owners = {
  pair: `pr${randomBytes(3).toString('hex')}`,
  crash: `cr${randomBytes(3).toString('hex')}`,
  broker: `bk${randomBytes(3).toString('hex')}`,
  tail: `tl${randomBytes(3).toString('hex')}`,
}
let dir: TempDir
let configFile: string
let orderEvents: { name: string; arn: string }
let inventoryEvents: { name: string; arn: string }
let uploads: string
let app: { stop(): Promise<void> }

/** The system under test: every order on order-events becomes a reservation on inventory-events. */
function startApplication(queueUrl: string, topicArn: string) {
  let running = true
  const loop = (async () => {
    while (running) {
      const { Messages = [] } = await plain.sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: queueUrl,
          WaitTimeSeconds: 1,
          MaxNumberOfMessages: 10,
        }),
      )
      for (const message of Messages) {
        const order = JSON.parse(message.Body ?? '{}') as { orderId?: string; qty?: number }
        if (order.orderId) {
          await plain.sns.send(
            new PublishCommand({
              TopicArn: topicArn,
              Message: JSON.stringify({
                type: 'StockReserved',
                orderId: order.orderId,
                qty: order.qty,
              }),
            }),
          )
        }
        await plain.sqs.send(
          new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle }),
        )
      }
    }
  })()
  return {
    async stop() {
      running = false
      await loop
    },
  }
}

beforeAll(async () => {
  ;[orderEvents, inventoryEvents] = await Promise.all([
    res.topic('order-events'),
    res.topic('inventory-events'),
  ])
  uploads = await res.bucket('uploads')
  const appQueue = await res.queue('reservations')
  await res.subscribe(orderEvents.arn, appQueue, { raw: true })
  app = startApplication(appQueue.url, inventoryEvents.arn)
  dir = await makeTempDir()
  configFile = await dir.write(
    'dye.config.ts',
    configSource({
      environments: {
        local: {
          region: REGION,
          localstack: { endpoint },
          createTaps: true,
          vars: { orderEvents: orderEvents.name, inventoryEvents: inventoryEvents.name, uploads },
        },
      },
      defaultEnvironment: 'local',
      allowedAccounts: [],
      taps: { warmup: '500ms' },
    }),
  )
}, 60_000)

afterAll(async () => {
  await app?.stop()
  await res.destroy()
  for (const owner of Object.values(owners)) {
    for (const url of await tapQueues(owner)) {
      await plain.sqs.send(new DeleteQueueCommand({ QueueUrl: url }))
    }
  }
  await dir?.remove()
})

async function tapQueues(owner: string): Promise<string[]> {
  const { QueueUrls = [] } = await plain.sqs.send(
    new ListQueuesCommand({ QueueNamePrefix: `dyetest-${owner}-` }),
  )
  return QueueUrls
}

const envFor = (owner: string): NodeJS.ProcessEnv => ({
  ...process.env,
  DYE_CONFIG: configFile,
  DYE_ENV: '',
  DYE_OWNER: owner,
  DYE_CACHE_DIR: dir.path,
  DYE_TEST_BROKER: '',
})

interface Finished {
  code: number | null
  stdout: string
  stderr: string
}

/** Runs a TypeScript file or the CLI in a child process, through jiti. */
function child(
  args: string[],
  env: NodeJS.ProcessEnv,
): { process: ChildProcess; done: Promise<Finished> } {
  const proc = spawnChild(process.execPath, ['--import', 'jiti/register', ...args], {
    cwd: ROOT,
    env,
  })
  let stdout = ''
  let stderr = ''
  proc.stdout?.on('data', (chunk) => {
    stdout += chunk
  })
  proc.stderr?.on('data', (chunk) => {
    stderr += chunk
  })
  const done = new Promise<Finished>((resolve) => {
    proc.on('exit', (code) => resolve({ code, stdout, stderr }))
  })
  return { process: proc, done }
}

/** Waits until a child prints `text` to a stream, or exits. */
function printed(proc: ChildProcess, stream: 'stdout' | 'stderr', text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let seen = ''
    proc[stream]?.on('data', (chunk) => {
      seen += chunk
      if (seen.includes(text)) resolve(seen)
    })
    proc.on('exit', () => reject(new Error(`exited before printing "${text}":\n${seen}`)))
  })
}

describe('M3 exit check', () => {
  it('runs two test processes against one topic at the same time, both passing', async () => {
    // Both processes wait for each other with their taps open, so their leases overlap.
    const barrier = join(dir.path, 'barrier')
    await mkdir(barrier, { recursive: true })
    const env = { ...envFor(owners.pair), TAP_RUN_BARRIER: barrier, TAP_RUN_PARTIES: '2' }
    const [first, second] = await Promise.all([
      child(['test/integration/children/tap-run.ts', 'first'], env).done,
      child(['test/integration/children/tap-run.ts', 'second'], env).done,
    ])
    for (const result of [first, second]) {
      expect(result.code, result.stderr).toBe(0)
      expect(JSON.parse(result.stdout).body).toMatchObject({ type: 'StockReserved', qty: 2 })
    }
    // Each process leased its own slot of the tap on inventory-events.
    const names = (await tapQueues(owners.pair)).map((url) => url.split('/').at(-1) ?? '')
    expect(names.map((n) => n.slice(-2)).sort()).toEqual(['-0', '-1'])
    expect(new Set(names.map((n) => n.slice(0, -2))).size).toBe(1)
  }, 90_000)

  it('cleans up after a run that was killed, with dye sweep', async () => {
    const env = envFor(owners.crash)
    const crashed = child(['test/integration/children/crash.ts'], env)
    const { key } = JSON.parse(await printed(crashed.process, 'stdout', '\n')) as { key: string }
    crashed.process.kill('SIGKILL')
    await crashed.done

    const objectStatus = () =>
      plain.s3.send(new HeadObjectCommand({ Bucket: uploads, Key: key })).then(
        () => 200,
        (e: { $metadata?: { httpStatusCode?: number } }) => e.$metadata?.httpStatusCode,
      )
    expect(await objectStatus()).toBe(200)
    const [queue] = await tapQueues(owners.crash)
    expect(queue).toBeDefined()
    const locks = join(dir.path, 'locks')
    expect((await readdir(locks)).some((n) => n.startsWith(`dyetest-${owners.crash}-`))).toBe(true)

    const swept = await child(['src/cli/index.ts', 'sweep', '--older-than', '0s'], env).done
    expect(swept.code, swept.stderr).toBe(0)
    expect(swept.stdout).toMatch(/removed {6}tap dyetest-/)
    expect(swept.stdout).toMatch(/replayed {5}ledger of run /)
    expect(swept.stdout).toMatch(/removed {6}stale lock dyetest-/)

    expect(await objectStatus()).toBe(404)
    expect(await tapQueues(owners.crash)).toEqual([])
    const subscriptions =
      (await plain.sns.send(new ListSubscriptionsByTopicCommand({ TopicArn: inventoryEvents.arn })))
        .Subscriptions ?? []
    expect(subscriptions.filter((s) => s.Endpoint?.includes(`dyetest-${owners.crash}-`))).toEqual(
      [],
    )
    expect(await readdir(join(dir.path, '.dye', 'ledger')).catch(() => [])).toEqual([])
    expect((await readdir(locks)).some((n) => n.startsWith(`dyetest-${owners.crash}-`))).toBe(false)
  }, 90_000)

  it('shows live messages with dye tail', async () => {
    const tail = child(
      [
        'src/cli/index.ts',
        'tail',
        `sns://${inventoryEvents.name}`,
        '--count',
        '1',
        '--format',
        'json',
      ],
      envFor(owners.tail),
    )
    await printed(tail.process, 'stderr', 'watching')
    await plain.sns.send(
      new PublishCommand({
        TopicArn: orderEvents.arn,
        Message: JSON.stringify({ orderId: 'live', qty: 5 }),
      }),
    )
    const result = await tail.done
    expect(result.code, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout).body).toEqual({
      type: 'StockReserved',
      orderId: 'live',
      qty: 5,
    })
  }, 60_000)

  for (const pool of ['forks', 'threads']) {
    it(`shares one tap between Vitest workers through the broker (${pool})`, async () => {
      const result = await new Promise<Finished>((resolve) => {
        const proc = spawnChild(
          process.execPath,
          [
            join(ROOT, 'node_modules/vitest/vitest.mjs'),
            'run',
            '--config',
            'test/fixtures/broker/vitest.config.ts',
            '--pool',
            pool,
          ],
          { cwd: ROOT, env: envFor(owners.broker) },
        )
        let stdout = ''
        let stderr = ''
        proc.stdout.on('data', (chunk) => {
          stdout += chunk
        })
        proc.stderr.on('data', (chunk) => {
          stderr += chunk
        })
        proc.on('exit', (code) => resolve({ code, stdout, stderr }))
      })
      expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0)
      expect(result.stdout).toContain('2 passed')
      // The broker's tap was the only one: no worker opened its own.
      expect(await tapQueues(owners.broker)).toHaveLength(1)
    }, 120_000)
  }
})
