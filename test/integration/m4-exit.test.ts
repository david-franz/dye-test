// M4's exit check (docs/plans/m4.md): the README's YAML example, exactly as written there, through
// `dye run` in a child process against LocalStack.
//
// The "application" runs in this process: an inventory API, and a consumer that takes each order
// from orders-in, stores it in orders, publishes StockReserved to inventory-events and reduces the
// SKU's stock. dye-test never touches its code.

import { randomBytes } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  CreateTableCommand,
  DeleteTableCommand,
  PutItemCommand,
  waitUntilTableExists,
} from '@aws-sdk/client-dynamodb'
import {
  CreateStreamCommand,
  DeleteStreamCommand,
  GetRecordsCommand,
  GetShardIteratorCommand,
  ListShardsCommand,
  waitUntilStreamExists,
} from '@aws-sdk/client-kinesis'
import { CreateTopicCommand, DeleteTopicCommand, PublishCommand } from '@aws-sdk/client-sns'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnChild } from '../helpers/children'
import { endpoint, plain, REGION } from '../helpers/localstack'
import { type StubServer, startStubServer } from '../helpers/stub-server'
import { configSource, makeTempDir, type TempDir } from '../helpers/temp'

const ROOT = join(import.meta.dirname, '..', '..')
const stage = `m4x${randomBytes(3).toString('hex')}`
const names = {
  stream: `orders-in-${stage}`,
  table: `orders-${stage}`,
  topic: `inventory-events-${stage}`,
}
let topicArn = ''
let dir: TempDir
let api: StubServer

/** The inventory service: SKUs with a stock level. */
const skus = new Map<string, { name: string; stock: number }>()
const deleted: string[] = []

/** The order consumer. With `publishing` off, it stores orders but never reserves stock. */
const consumer = { publishing: true, stopped: false, done: Promise.resolve() }

async function consume(): Promise<void> {
  const { Shards = [] } = await plain.kinesis.send(
    new ListShardsCommand({ StreamName: names.stream }),
  )
  const iterators = await Promise.all(
    Shards.map(
      async (shard) =>
        (
          await plain.kinesis.send(
            new GetShardIteratorCommand({
              StreamName: names.stream,
              ShardId: shard.ShardId,
              ShardIteratorType: 'LATEST',
            }),
          )
        ).ShardIterator,
    ),
  )
  while (!consumer.stopped) {
    for (const [i, iterator] of iterators.entries()) {
      if (!iterator) continue
      const out = await plain.kinesis.send(new GetRecordsCommand({ ShardIterator: iterator }))
      iterators[i] = out.NextShardIterator
      for (const record of out.Records ?? []) {
        const order = JSON.parse(Buffer.from(record.Data ?? []).toString('utf8')) as {
          orderId: string
          sku: string
          qty: number
        }
        await plain.dynamodb.send(
          new PutItemCommand({
            TableName: names.table,
            Item: {
              orderId: { S: order.orderId },
              sku: { S: order.sku },
              qty: { N: String(order.qty) },
            },
          }),
        )
        if (!consumer.publishing) continue
        const sku = skus.get(order.sku)
        if (sku) sku.stock -= order.qty
        await plain.sns.send(
          new PublishCommand({
            TopicArn: topicArn,
            Message: JSON.stringify({
              type: 'StockReserved',
              orderId: order.orderId,
              sku: order.sku,
            }),
          }),
        )
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

/** The README's YAML example, from the README itself. */
async function readmeScenario(): Promise<string> {
  const readme = await readFile(join(ROOT, 'README.md'), 'utf8')
  const block = readme.match(/```yaml\n(name: order reserves stock\n[\s\S]*?)```/)?.[1]
  if (!block) throw new Error("README.md has no 'order reserves stock' YAML example")
  return block
}

beforeAll(async () => {
  let next = 0
  api = await startStubServer({
    'POST /skus': (req) => {
      const id = `sku-${++next}`
      const body = req.json as { name: string; stock: number }
      skus.set(id, { name: body.name, stock: body.stock })
      return { status: 201, body: { id, ...body } }
    },
    'GET /skus/:id': (req) => {
      const sku = skus.get(req.params.id ?? '')
      return sku ? { body: { id: req.params.id, ...sku } } : { status: 404, body: {} }
    },
    'DELETE /skus/:id': (req) => {
      deleted.push(req.params.id ?? '')
      skus.delete(req.params.id ?? '')
      return { status: 204 }
    },
  })
  await Promise.all([
    plain.kinesis.send(new CreateStreamCommand({ StreamName: names.stream, ShardCount: 2 })),
    plain.dynamodb.send(
      new CreateTableCommand({
        TableName: names.table,
        AttributeDefinitions: [{ AttributeName: 'orderId', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'orderId', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    ),
    plain.sns.send(new CreateTopicCommand({ Name: names.topic })).then((t) => {
      topicArn = t.TopicArn ?? ''
    }),
  ])
  await Promise.all([
    waitUntilStreamExists(
      { client: plain.kinesis, maxWaitTime: 60, minDelay: 1 },
      { StreamName: names.stream },
    ),
    waitUntilTableExists(
      { client: plain.dynamodb, maxWaitTime: 60, minDelay: 1 },
      { TableName: names.table },
    ),
  ])
  consumer.done = consume()

  dir = await makeTempDir()
  await dir.write(
    'dye.config.ts',
    configSource(
      {
        environments: {
          local: { region: REGION, localstack: { endpoint }, createTaps: true, vars: { stage } },
        },
        defaultEnvironment: 'local',
        allowedAccounts: [],
        defaults: { within: '10s' },
        taps: { warmup: '300ms', kinesisPollInterval: '200ms' },
      },
      `config.apis = { inventory: { baseUrl: ${JSON.stringify(api.url)} } }`,
    ),
  )
  await dir.write('e2e/order-reserves-stock.dye.yaml', await readmeScenario())
}, 120_000)

afterAll(async () => {
  consumer.stopped = true
  await consumer.done.catch(() => {})
  await api?.close()
  await dir?.remove()
  await Promise.allSettled([
    plain.kinesis.send(
      new DeleteStreamCommand({ StreamName: names.stream, EnforceConsumerDeletion: true }),
    ),
    plain.dynamodb.send(new DeleteTableCommand({ TableName: names.table })),
    plain.sns.send(new DeleteTopicCommand({ TopicArn: topicArn })),
  ])
})

interface Finished {
  code: number | null
  stdout: string
  stderr: string
}

function dyeRun(out: string): Promise<Finished> {
  const child = spawnChild(
    process.execPath,
    [
      '--import',
      'jiti/register',
      'src/cli/index.ts',
      'run',
      join(dir.path, 'e2e', 'order-reserves-stock.dye.yaml'),
      '--reporter',
      'console',
      '--reporter',
      'json',
      '--reporter',
      'junit',
      '--out',
      out,
    ],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        DYE_CONFIG: join(dir.path, 'dye.config.ts'),
        DYE_ENV: '',
        DYE_OWNER: 'm4exit',
        DYE_CACHE_DIR: dir.path,
        DYE_TEST_BROKER: '',
        CI: '1',
      },
    },
  )
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    stdout += chunk
  })
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  return new Promise((resolve) => {
    child.on('exit', (code) => resolve({ code, stdout, stderr }))
  })
}

async function runReport(out: string) {
  const [file] = (await readdir(out)).filter((f) => f.startsWith('m4exit-'))
  return JSON.parse(await readFile(join(out, file ?? ''), 'utf8'))
}

describe('M4 exit check: the README example through dye run', () => {
  it('passes, with the trace, the reports, and the SKU deleted', async () => {
    consumer.publishing = true
    const out = join(dir.path, 'pass')
    const result = await dyeRun(out)
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0)

    const lines = result.stdout.split('\n')
    expect(lines).toContainEqual(
      expect.stringMatching(/^✓ order reserves stock {3}run=\w+ {2}env=local/),
    )
    for (const [step, what] of [
      ['send', `put kinesis ${names.stream}`],
      ['stored', `dynamodb ${names.table}`],
      ['reserved', `sns ${names.topic}`],
      ['stock', 'GET /skus/'],
    ]) {
      expect(lines).toContainEqual(expect.stringMatching(new RegExp(`^  ${step} +${what}`)))
    }
    expect(result.stdout).toContain('1 scenario: 1 passed in ')

    // The inline fixture's SKU was created through the API, and deleted at the end.
    const [created] = [...deleted]
    expect(created).toMatch(/^sku-\d+$/)
    expect(skus.has(created as string)).toBe(false)

    const junit = await readFile(join(out, 'junit.xml'), 'utf8')
    expect(junit).toContain('tests="1" failures="0" errors="0" skipped="0"')
    expect(junit).toContain(
      '<testcase name="order reserves stock" classname="e2e/order-reserves-stock.dye.yaml"',
    )
    const summary = JSON.parse(await readFile(join(out, 'report.json'), 'utf8'))
    expect(summary.scenarios).toMatchObject([{ name: 'order reserves stock', status: 'passed' }])
    const report = await runReport(out)
    expect(report).toMatchObject({
      version: 1,
      status: 'passed',
      scenario: { name: 'order reserves stock' },
    })
    expect(
      report.observations.map((o: { checkpoint: string; kind: string }) => [o.checkpoint, o.kind]),
    ).toEqual([
      ['stored', 'matched'],
      ['reserved', 'matched'],
    ])
    expect(report.observations[1].body).toMatchObject({ type: 'StockReserved', sku: created })
  }, 90_000)

  it('says it got stuck between stored and reserved when nothing is published', async () => {
    consumer.publishing = false
    deleted.length = 0
    const out = join(dir.path, 'fail')
    const result = await dyeRun(out)
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(1)
    expect(result.stdout).toContain('✗ order reserves stock')
    expect(result.stdout).toContain('stuck between stored and reserved')
    expect(result.stdout).toMatch(/reserved +sns .* not reached within 10s/)
    expect(result.stdout).toContain('1 scenario: 0 passed, 1 failed in ')

    // Cleanup still ran.
    expect(deleted).toHaveLength(1)

    const junit = await readFile(join(out, 'junit.xml'), 'utf8')
    expect(junit).toContain('tests="1" failures="1"')
    expect(junit).toContain(
      '<failure message="stuck between stored and reserved" type="DyeTimeoutError">',
    )
    const report = await runReport(out)
    expect(report).toMatchObject({ status: 'failed', error: { name: 'DyeTimeoutError' } })
  }, 90_000)
})
