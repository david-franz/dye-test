// biome-ignore-all lint/suspicious/noTemplateCurlyInString: scenarios are full of literal ${…}.
// M4 step 2 against LocalStack: YAML scenarios through the interpreter, for every target kind, with
// inline and TypeScript fixtures, the aws escape hatch, cleanup steps, and ledger replay by sweep.

import { GetItemCommand } from '@aws-sdk/client-dynamodb'
import { HeadObjectCommand } from '@aws-sdk/client-s3'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { awsConnector } from '../../src/aws/connect'
import { awsReplayer } from '../../src/aws/replay'
import { TAP_ADAPTERS } from '../../src/aws/taps'
import { clearConfigCache } from '../../src/core/config/load'
import { DyeAssertionError, DyeGuardError, DyeTimeoutError } from '../../src/core/errors'
import { createLogger } from '../../src/core/log'
import { type Session, SessionCache } from '../../src/core/session'
import { sweep } from '../../src/core/sweep'
import { runScenario, type ScenarioResult } from '../../src/yaml/interpret'
import { loadScenario } from '../../src/yaml/load'
import { endpoint, localstackResources, plain, REGION } from '../helpers/localstack'
import { type StubServer, startStubServer } from '../helpers/stub-server'
import { configSource, makeTempDir, repoModule, type TempDir } from '../helpers/temp'

const res = localstackResources('yaml')
let dir: TempDir
let stub: StubServer
let session: Session
let crashSession: Session
const vars: Record<string, string> = {}
const skus = new Map<string, number>()
let nextSku = 1

beforeAll(async () => {
  const [topic, queue, bucket, table, stream] = await Promise.all([
    res.topic('events'),
    res.queue('orders'),
    res.bucket('uploads'),
    res.table('orders', { pk: 'id' }),
    res.stream('orders-in'),
  ])
  Object.assign(vars, {
    topic: topic.name,
    queue: queue.name,
    bucket,
    table,
    stream: stream.name,
  })
  stub = await startStubServer({
    'POST /skus': (req) => {
      const id = `sku-${nextSku++}`
      skus.set(id, (req.json as { stock: number }).stock)
      return { status: 201, body: { id } }
    },
    'GET /skus/:id': (req) =>
      skus.has(req.params.id ?? '')
        ? { body: { id: req.params.id, stock: skus.get(req.params.id ?? '') } }
        : { status: 404 },
    'DELETE /skus/:id': (req) => {
      skus.delete(req.params.id ?? '')
      return { status: 204 }
    },
  })
  dir = await makeTempDir()
  await dir.write(
    'fixtures.ts',
    `import { defineFixture } from ${repoModule('src/index')}
export const sku = defineFixture('sku', {
  create: async ({ api }, params: { stock: number }) => {
    const res = await api.inventory.post('/skus', { stock: params.stock })
    return { id: res.body.id as string }
  },
  delete: async ({ api }, data) => {
    await api.inventory.delete(\`/skus/\${data.id}\`)
  },
})
`,
  )
  const base = {
    environments: { local: { region: REGION, localstack: { endpoint }, createTaps: true, vars } },
    defaultEnvironment: 'local',
    allowedAccounts: [],
    fixtures: ['fixtures.ts'],
    taps: { warmup: '300ms' },
  }
  const extra = `config.apis = { inventory: { baseUrl: ${JSON.stringify(stub.url)} } }`
  clearConfigCache()
  vi.stubEnv('DYE_CACHE_DIR', dir.path)
  vi.stubEnv('DYE_OWNER', 'yamltest')
  vi.stubEnv('STUB_URL', stub.url)
  const log = createLogger('silent')
  const sessions = new SessionCache(awsConnector)
  session = await sessions.get({
    configFile: await dir.write('dye.config.ts', configSource(base, extra)),
    log,
  })
  // Cleanup has no time at all here, so the ledger is left as a crashed run's would be.
  crashSession = await sessions.get({
    configFile: await dir.write(
      'crash/dye.config.ts',
      configSource({ ...base, fixtures: [], defaults: { cleanupTimeout: 0 } }, extra),
    ),
    log,
  })
}, 120_000)

afterAll(async () => {
  vi.unstubAllEnvs()
  await stub?.close()
  await dir?.remove()
  await res.destroy()
})

let n = 0
async function scenario(text: string, on: Session = session): Promise<ScenarioResult> {
  const file = await dir.write(`scenarios/s${++n}.dye.yaml`, text)
  return runScenario(on, await loadScenario(file), { printTrace: 'failures' })
}

function passed(result: ScenarioResult): ScenarioResult {
  if (result.status !== 'passed') throw result.error
  return result
}

describe('YAML scenarios', () => {
  it('put and reach every kind of target', async () => {
    const result = passed(
      await scenario(`name: every target
steps:
  - id: sent
    put: sqs://\${vars.queue}
    body: { orderId: "\${dye}" }
  - id: published
    put: sns://\${vars.topic}
    body: { orderId: "\${dye}", kind: order }
    attributes: { source: yaml }
  - id: heard
    reach: sns://\${vars.topic}
    correlate: $.body.orderId
    match: { body: { kind: order }, attributes: { source: yaml } }
  - id: streamed
    put: kinesis://\${vars.stream}
    body: { orderId: "\${dye}" }
  - id: read
    reach: kinesis://\${vars.stream}
    correlate: $.body.orderId
    partitionKey: \${dye}
  - id: uploaded
    put: s3://\${vars.bucket}/in/\${dye}.json
    body: { orderId: "\${dye}", qty: 2 }
  - id: object
    reach: s3://\${vars.bucket}/in/\${dye}.json
    match: { body: { qty: 2 } }
  - id: stored
    put: dynamodb://\${vars.table}
    item: { id: "\${dye}", status: NEW }
  - id: item
    reach: dynamodb://\${vars.table}
    key: { id: "\${dye}" }
    match: { body: { status: NEW } }
  - id: quiet
    never: sns://\${vars.topic}
    correlate: $.body.orderId
    equals: someone-else
    within: 300ms
assert:
  - latency: { from: published, to: heard, warnOver: 1m }
`),
    )
    const steps = result.value?.steps as Record<string, Record<string, unknown>>
    expect(steps.sent?.meta).toMatchObject({ messageId: expect.any(String) })
    expect(steps.heard).toMatchObject({ body: { kind: 'order' }, attributes: { source: 'yaml' } })
    expect(steps.heard?.raw).toBeUndefined()
    expect(steps.read?.meta).toMatchObject({ partitionKey: expect.any(String) })
    expect(steps.object).toMatchObject({ body: { qty: 2 } })
    expect(steps.item).toMatchObject({ body: { status: 'NEW' } })
    expect(steps.quiet).toBeNull()
    expect(result.report?.entries.map((e) => [e.id, e.status])).toEqual(
      expect.arrayContaining([
        ['heard', 'ok'],
        ['read', 'ok'],
        ['object', 'ok'],
        ['item', 'ok'],
        ['quiet', 'ok'],
      ]),
    )
    // What the scenario wrote to S3 and DynamoDB was cleaned up.
    const dye = (steps.item as { body: { id: string } }).body.id
    const head = await plain.s3
      .send(new HeadObjectCommand({ Bucket: vars.bucket, Key: `in/${dye}.json` }))
      .then(
        () => 200,
        (e: { $metadata?: { httpStatusCode?: number } }) => e.$metadata?.httpStatusCode,
      )
    expect(head).toBe(404)
    const { Item } = await plain.dynamodb.send(
      new GetItemCommand({ TableName: vars.table, Key: { id: { S: dye } } }),
    )
    expect(Item).toBeUndefined()
  })

  it('creates inline and TypeScript fixtures, calls the API, and deletes them in reverse', async () => {
    const before = stub.requests.length
    const result = passed(
      await scenario(`name: fixtures and calls
vars: { stock: 5 }
fixtures:
  - id: own
    create: { call: POST /skus, api: inventory, body: { stock: "\${vars.stock}" }, expect: { status: 201 } }
    data: { id: $.body.id }
    delete: { call: "DELETE /skus/\${fixtures.own.id}", api: inventory }
  - id: shared
    use: sku
    with: { stock: 3 }
steps:
  - id: look
    call: GET /skus/\${fixtures.own.id}
    api: inventory
    expect: { status: 200, body: { stock: 5 } }
  - id: polled
    eventually: GET /skus/\${fixtures.shared.id}
    api: inventory
    interval: 50ms
    expect: { body: { stock: 3 } }
  - id: raw
    call: GET \${env.STUB_URL}/skus/\${fixtures.own.id}
cleanup:
  - call: GET /skus/\${steps.look.body.id}
    api: inventory
`),
    )
    expect(result.value?.steps.look).toMatchObject({ status: 200, body: { stock: 5 } })
    expect(result.value?.steps.raw).toMatchObject({ status: 200 })
    const calls = stub.requests.slice(before).map((r) => `${r.method} ${r.path}`)
    const fixtures = (result.value?.fixtures ?? {}) as Record<string, { id: string }>
    const own = fixtures.own?.id ?? ''
    const shared = fixtures.shared?.id ?? ''
    // The cleanup step ran after the steps and before the fixtures' deletes, newest first.
    expect(calls.slice(-3)).toEqual([
      `GET /skus/${own}`,
      `DELETE /skus/${shared}`,
      `DELETE /skus/${own}`,
    ])
    expect(skus.has(own) || skus.has(shared)).toBe(false)
  })

  it('says which step failed, where it is, and where the run got stuck', async () => {
    const result = await scenario(`name: stuck
steps:
  - id: sent
    put: sns://\${vars.topic}
    body: { orderId: "\${dye}" }
  - id: nowhere
    reach: sns://\${vars.topic}
    correlate: $.body.missing
    within: 1s
`)
    expect(result.status).toBe('failed')
    expect(result.error).toBeInstanceOf(DyeTimeoutError)
    const message = (result.error as Error).message
    expect(message).toMatch(
      /^step nowhere \(.*s\d+\.dye\.yaml:6:5\): reach "nowhere" not reached within 1s/,
    )
    expect(message).toContain('stuck between sent and nowhere')
    expect(result.report?.status).toBe('failed')
    expect(result.report?.entries.map((e) => e.id)).toContain('nowhere')
  })

  it('fails expect with the differences, and latency under with the measurement', async () => {
    const expectFailed = await scenario(`name: expect fails
fixtures:
  - { id: s, create: { call: POST /skus, api: inventory, body: { stock: 1 } } }
steps:
  - call: GET /skus/\${fixtures.s.id}
    api: inventory
    expect: { body: { stock: 2 } }
`)
    expect(expectFailed.error).toBeInstanceOf(DyeAssertionError)
    expect((expectFailed.error as Error).message).toContain('body.stock: expected 2, got 1')

    const slow = await scenario(`name: too slow
steps:
  - id: a
    sleep: 0
  - id: b
    sleep: 300ms
assert:
  - latency: { from: a, to: b, under: 10ms }
`)
    expect(slow.error).toBeInstanceOf(DyeAssertionError)
    expect((slow.error as Error).message).toMatch(/^latency a → b was 3\d\dms, over the 10ms limit/)
  })

  it('runs aws steps with the run credentials, but never on an account outside the allowlist', async () => {
    const ok = passed(
      await scenario(`name: aws step
steps:
  - id: put
    put: dynamodb://\${vars.table}
    item: { id: "\${dye}", state: DONE }
  - id: got
    eventually:
      aws: { service: dynamodb, command: GetItem, input: { TableName: "\${vars.table}", Key: { id: { S: "\${dye}" } } } }
    expect: { output: { Item: { state: { S: DONE } } } }
  - id: direct
    aws: { service: sqs, command: GetQueueUrl, input: { QueueName: "\${vars.queue}" } }
    expect: { output: { QueueUrl: { $contains: "\${vars.queue}" } } }
`),
    )
    expect(ok.value?.steps.direct).toMatchObject({ output: { QueueUrl: expect.any(String) } })
    expect(ok.value?.steps.direct).not.toHaveProperty('output.$metadata')

    const refused = await scenario(`name: aws guard
steps:
  - aws: { service: sns, command: GetTopicAttributes, input: { TopicArn: "arn:aws:sns:${REGION}:999999999999:theirs" } }
`)
    expect(refused.error).toBeInstanceOf(DyeGuardError)
    expect((refused.error as Error).message).toContain('which the account guard refuses')
  })

  it("leaves a crashed run's inline fixture in the ledger, and sweep deletes it", async () => {
    const result = passed(
      await scenario(
        `name: crashed
fixtures:
  - id: left
    create: { call: POST /skus, api: inventory, body: { stock: 9 } }
    data: { id: $.body.id }
    delete: { call: "DELETE /skus/\${fixtures.left.id}", api: inventory }
steps:
  - sleep: 0
`,
        crashSession,
      ),
    )
    const fixtures = (result.value?.fixtures ?? {}) as Record<string, { id: string }>
    const left = fixtures.left?.id ?? ''
    expect(skus.has(left)).toBe(true)
    expect(result.report?.ledgerFile).toBeDefined()
    const report = await sweep(
      crashSession,
      {
        tapAdapters: Object.values(TAP_ADAPTERS),
        replayer: awsReplayer,
        env: { DYE_CACHE_DIR: dir.path },
      },
      { olderThanMs: 0, ledgerOnly: true },
    )
    expect(report.ledgers.map((l) => [l.status, l.results.map((r) => r.entry.kind)])).toEqual([
      ['replayed', ['http']],
    ])
    expect(skus.has(left)).toBe(false)
  })
})
