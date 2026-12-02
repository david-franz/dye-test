// biome-ignore-all lint/suspicious/noTemplateCurlyInString: scenarios are full of literal ${…}.
// M4 step 4 against LocalStack: `dye doctor` as a real CLI process, on a flow whose resources
// exist, scenarios that name ones that don't, and --probe-taps.

import { join } from 'node:path'
import { ListQueuesCommand } from '@aws-sdk/client-sqs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnChild } from '../helpers/children'
import { endpoint, localstackResources, plain, REGION } from '../helpers/localstack'
import { type StubServer, startStubServer } from '../helpers/stub-server'
import { configSource, makeTempDir, repoModule, type TempDir } from '../helpers/temp'

const ROOT = join(import.meta.dirname, '..', '..')
const res = localstackResources('doctor')
let dir: TempDir
let stub: StubServer
const names = { stream: '', topic: '', queue: '', bucket: '', table: '' }

beforeAll(async () => {
  ;[names.stream, names.topic, names.queue, names.bucket, names.table] = await Promise.all([
    res.stream('orders').then((s) => s.name),
    res.topic('events').then((t) => t.name),
    res.queue('work').then((q) => q.name),
    res.bucket('uploads'),
    res.table('orders', { pk: 'orderId' }),
  ])
  stub = await startStubServer({ 'GET /': () => ({ status: 404, body: {} }) })
  dir = await makeTempDir()
  const config = configSource(
    {
      environments: {
        local: {
          region: REGION,
          localstack: { endpoint },
          createTaps: true,
          vars: { ...names, stage: 'doctor' },
        },
      },
      defaultEnvironment: 'local',
      allowedAccounts: [],
      flows: ['flows/*.ts'],
    },
    `
config.apis = {
  inventory: { baseUrl: ${JSON.stringify(stub.url)} },
  down: { baseUrl: 'http://127.0.0.1:9' },
}`,
  )
  await dir.write('dye.config.ts', config)
  await dir.write(
    'flows/orders.ts',
    `import { defineFlow } from ${repoModule('src/index')}
import { dynamodb, kinesis, s3, sns, sqs } from ${repoModule('src/aws/index')}

export const orders = defineFlow('orders', {
  sources: {
    ordersIn: kinesis.stream(({ vars }) => vars.stream as string),
    work: sqs.queue(${JSON.stringify(names.queue)}),
  },
  checkpoints: {
    stored: dynamodb.table(${JSON.stringify(names.table)}, { key: ({ dye }) => ({ orderId: dye }) }),
    events: sns.topic(${JSON.stringify(names.topic)}, { correlate: '$.body.orderId' }),
    uploaded: s3.bucket(${JSON.stringify(names.bucket)}, { key: ({ dye }) => dye }),
  },
})
`,
  )
  await dir.write(
    'e2e/missing.dye.yaml',
    `name: missing things
flow: orders
steps:
  - put: ordersIn
    body: { orderId: "\${dye}" }
  - put: sns://missing-\${vars.stage}
    body: {}
  - reach: sns://\${vars.topic}
    correlate: $.body.orderId
  - put: s3://per-run-\${dye}/x.json
    body: {}
  - put: sqs://missing-queue-\${vars.stage}
    body: {}
`,
  )
}, 120_000)

afterAll(async () => {
  await stub?.close()
  await dir?.remove()
  await res.destroy()
})

interface Finished {
  code: number | null
  stdout: string
  stderr: string
}

function doctor(args: string[]): Promise<Finished> {
  const child = spawnChild(
    process.execPath,
    ['--import', 'jiti/register', 'src/cli/index.ts', 'doctor', ...args],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        DYE_CONFIG: join(dir.path, 'dye.config.ts'),
        DYE_ENV: '',
        DYE_OWNER: 'doctor',
        DYE_CACHE_DIR: dir.path,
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

describe('dye doctor', () => {
  it("checks LocalStack, the APIs and every resource in the config's flows", async () => {
    const result = await doctor([])
    const lines = result.stdout.split('\n')
    expect(lines[0]).toMatch(/^dye {2}env=local {2}account=000000000000/)
    expect(lines).toContain(`✓ localstack ${endpoint}  healthy`)
    expect(lines).toContain(`✓ api inventory  ${stub.url} responded 404`)
    expect(lines).toContainEqual(
      expect.stringMatching(/^✗ api down {2}http:\/\/127\.0\.0\.1:9 not reachable/),
    )
    expect(lines).toContain(`✓ kinesis ${names.stream}  DescribeStreamSummary (flow orders)`)
    expect(lines).toContain(`✓ sqs ${names.queue}  GetQueueUrl (flow orders)`)
    expect(lines).toContain(`✓ dynamodb ${names.table}  DescribeTable (flow orders)`)
    expect(lines).toContain(`✓ sns ${names.topic}  GetTopicAttributes (flow orders)`)
    expect(lines).toContain(`✓ s3 ${names.bucket}  HeadBucket (flow orders)`)
    // With createTaps on, the flow's SNS checkpoint is watched directly.
    expect(lines).toContain(
      `✓ watch sns ${names.topic}  directly, with a dyetest-* SQS queue subscribed to the topic (flow orders)`,
    )
    // The flow sends test data and taps a topic directly here.
    expect(lines).toContain(
      'permissions: read, write, taps (example policies in docs/iam: dye-test-read.json, dye-test-write.json, dye-test-taps.json)',
    )
    expect(result.stdout).toContain('doctor: 8 passed, 1 failed')
    expect(result.code, result.stderr).toBe(1)
  }, 60_000)

  it('checks the targets of the scenarios given, and says which it can only check in a run', async () => {
    const result = await doctor([join(dir.path, 'e2e')])
    const lines = result.stdout.split('\n')
    expect(lines).toContainEqual(
      expect.stringMatching(
        /^✗ sns missing-doctor {2}Topic missing-doctor .*doesn't exist .*\(e2e\/missing\.dye\.yaml:6\)$/,
      ),
    )
    expect(lines).toContainEqual(
      expect.stringMatching(
        /^✗ sqs missing-queue-doctor {2}Queue missing-queue-doctor .*doesn't exist/,
      ),
    )
    // Used by both the flow and a scenario step.
    expect(lines).toContain(
      `✓ sns ${names.topic}  GetTopicAttributes (flow orders, e2e/missing.dye.yaml:8)`,
    )
    expect(lines).toContainEqual(
      expect.stringMatching(
        /^- s3:\/\/per-run-\$\{dye\}\/x\.json {2}uses \$\{dye\}, known only during a run/,
      ),
    )
    expect(result.code, result.stderr).toBe(1)
  }, 60_000)

  it('creates and deletes a probe tap queue with --probe-taps', async () => {
    const result = await doctor(['--probe-taps'])
    expect(result.stdout).toMatch(
      /✓ tap queues {2}created and deleted dyetest-probe-doctor-[0-9a-f]{6}/,
    )
    const left = await plain.sqs.send(
      new ListQueuesCommand({ QueueNamePrefix: 'dyetest-probe-doctor' }),
    )
    expect(left.QueueUrls ?? []).toEqual([])
  }, 60_000)
})
