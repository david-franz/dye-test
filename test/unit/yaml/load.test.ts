// biome-ignore-all lint/suspicious/noTemplateCurlyInString: scenarios are full of literal ${…}.

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { dynamodb, kinesis, sns } from '../../../src/aws/index'
import { defineFlow } from '../../../src/core/flow'
import { type Problem, parseRequestLine, parseScenario } from '../../../src/yaml/load'
import { checkFlowNames } from '../../../src/yaml/scenarios'

const ROOT = join(import.meta.dirname, '..', '..', '..')

/** The problems for a scenario, as `line:col message`. */
function problems(text: string): string[] {
  return parseScenario(text, 'test.dye.yaml').problems.map((p) => `${p.line}:${p.col} ${p.message}`)
}

/** A yaml code block from a markdown file, by its first line. */
async function example(file: string, firstLine: string): Promise<string> {
  const text = await readFile(join(ROOT, file), 'utf8')
  const start = text.indexOf(`\`\`\`yaml\n${firstLine}`)
  expect(start).toBeGreaterThan(-1)
  const body = text.slice(start + '```yaml\n'.length)
  return body.slice(0, body.indexOf('```'))
}

describe('loading scenarios', () => {
  it("loads the README's example", async () => {
    const result = parseScenario(await example('README.md', 'name: order reserves stock'), 'r.yaml')
    expect(result.problems).toEqual([])
    const scenario = result.scenario
    expect(scenario?.name).toBe('order reserves stock')
    expect(scenario?.fixtures).toMatchObject([
      {
        kind: 'inline',
        id: 'sku',
        create: { method: 'POST', target: '/skus', api: 'inventory' },
        data: { id: '$.body.id' },
        delete: { method: 'DELETE', target: '/skus/${fixtures.sku.id}', api: 'inventory' },
      },
    ])
    expect(scenario?.steps.map((s) => [s.kind, s.id])).toEqual([
      ['put', 'send'],
      ['reach', 'stored'],
      ['reach', 'reserved'],
      ['eventually', 'stock'],
    ])
    expect(scenario?.assert).toMatchObject([{ from: 'send', to: 'reserved', under: '5s' }])
  })

  it("loads the spec's example (§8.7), with default ids by position", async () => {
    const result = parseScenario(
      await example('docs/SPEC.md', '# yaml-language-server: $schema=../../node_modules'),
      's.yaml',
    )
    expect(result.problems).toEqual([])
    expect(result.scenario?.steps.map((s) => s.id)).toEqual([
      'upload',
      'parsed',
      'reserved',
      'shipped',
      'step5',
      'status',
    ])
    expect(result.scenario?.dyes).toEqual({ order: { format: 'uuid' } })
    expect(result.scenario?.environments).toEqual(['local', 'dev', 'staging'])
  })

  it('loads every step kind', () => {
    const result = parseScenario(
      `name: all kinds
vars: { stage: dev }
dyes: { order: {}, sku: { format: numeric, digits: 8 } }
timeout: 2m
defaults: { within: 20s }
steps:
  - { id: put, put: "sqs://orders-\${vars.stage}", body: { id: "\${dye}" }, delay: 1s }
  - { id: reach, reach: "sns://events", correlate: $.body.id, count: 2, filter: dye-prefix }
  - { id: never, never: "kinesis://alerts", correlate: $.body.id, within: 5s, partitionKey: "\${dye}" }
  - { id: call, call: "POST /orders", api: shop, body: { qty: 1 }, expect: { status: 201 } }
  - { id: polled, eventually: "GET /orders/\${dye}", api: shop, interval: 1s, expect: { status: 200 } }
  - id: aws
    eventually: { aws: { service: dynamodb, command: GetItem, input: { TableName: t } } }
    expect: { output: { Item: { s: { S: DONE } } } }
  - { id: module, run: ./check.ts, with: { order: "\${dyes.order}" } }
  - { id: ran, eventually: { run: ./ready.ts }, within: 1m }
  - { id: direct, aws: { service: sqs, command: GetQueueUrl, input: { QueueName: q } } }
  - { id: lookup, reach: "dynamodb://orders", key: { id: "\${dye}" }, timestampFrom: $.at, interval: 500ms }
  - { id: object, reach: "s3://receipts/r/\${dye}.json", decode: json }
  - { id: upload, put: "s3://uploads/in/\${dye}.json", file: ./order.json, metadata: { a: b } }
  - { id: item, put: "dynamodb://orders", item: { id: "\${dye}" }, cleanup: false }
  - { id: stream, put: "kinesis://orders-in", body: x, partitionKey: k, readback: false }
  - sleep: 1s
cleanup:
  - { call: "DELETE /orders/\${dye}", api: shop }
assert:
  - latency: { from: put, to: reach, warnOver: 10s }
`,
      'all.yaml',
    )
    expect(result.problems).toEqual([])
    expect(result.scenario?.steps.map((s) => s.kind)).toEqual([
      'put',
      'reach',
      'never',
      'call',
      'eventually',
      'eventually',
      'run',
      'eventually',
      'aws',
      'reach',
      'reach',
      'put',
      'put',
      'put',
      'sleep',
    ])
    expect(result.scenario?.cleanup.map((s) => s.id)).toEqual(['cleanup1'])
    expect(result.scenario?.within).toBe('20s')
  })

  it('reports problems with their line and column, in file order', () => {
    expect(
      problems(`name: broken
fixtures:
  - id: sku
    create: { call: POST /skus, body: { n: "\${steps.send.meta}" } }
steps:
  - id: send
    put: kinesis://orders-in
    body: { orderId: "\${dye}" }
    bogus: 1
  - reach: sns://events-\${steps.send.meta.messageId}
    correlate: $.body.id
  - put: s3://bucket
    body: x
  - reach: sqs://orders
  - call: inventory.getSku
  - reach: dynamodb://orders
    key: { id: "\${fixtures.nope.id}" }
    within: soon
  - put: kinesis://x
    reach: sns://y
  - eventually: GET /x
  - sleep: 1s
    id: send
  - reach: sns://z
    correlate: $.id
    key: k
  - reach: kafka://topic
  - reach: \${steps.later.x}
assert:
  - latency: { from: send, to: nowhere, under: 1s }
`),
    ).toEqual([
      '4:44 fixtures[0].create.body.n: ${steps.send.meta}: fixtures are created before any step runs',
      expect.stringMatching(/^9:5 steps\[0\]: unknown field "bogus"; a put step takes id, name,/),
      '10:12 steps[1].reach: ${steps.send.meta.messageId}: a reach or never target, correlate, filter or decode can only use vars, env, environment, run, dye and dyes, so its tap can open before the first fixture',
      '12:10 steps[2].put: an S3 put needs a key in the target: s3://<bucket>/<key>',
      expect.stringMatching(/^14:12 steps\[3\]\.reach: an SQS queue can't be a checkpoint/),
      expect.stringMatching(
        /^15:11 steps\[4\]\.call: "inventory\.getSku" looks like an OpenAPI operation call .* arrives in 0\.2/,
      ),
      `17:16 steps[5].key.id: \${fixtures.nope.id}: there's no fixture "nope". Fixtures: sku`,
      '18:13 steps[5].within: must be a duration like 500ms, 10s, 2m or 1m30s',
      '19:5 steps[6]: a step has one action, but this one has put and reach',
      '21:5 steps[7]: eventually needs expect: what the response should match, like { status: 200 }',
      '22:5 steps[8]: the id "send" is already used by steps[0]',
      "26:10 steps[9].key: sns:// checkpoints don't take key",
      expect.stringMatching(/^27:12 steps\[10\]\.reach: "kafka:\/\/topic" has an unknown scheme/),
      // A target that is only a template has no scheme, so it reads as a flow name.
      '28:12 steps[11].reach: "${steps.later.x}" is a flow name, so the scenario needs flow: (or write a target like sns://${steps.later.x})',
      '28:12 steps[11].reach: ${steps.later.x}: a reach or never target, correlate, filter or decode can only use vars, env, environment, run, dye and dyes, so its tap can open before the first fixture',
      expect.stringMatching(/^30:32 assert\[0\]\.latency\.to: "nowhere" isn't a step id/),
    ])
  })

  it('finds missing fields, wrong types and YAML errors', () => {
    expect(problems('steps: []\n')).toEqual([
      '1:1 name: is required',
      '1:8 steps: needs at least one step',
    ])
    expect(
      problems('name: x\nsteps:\n  - put: sns://t\n    body: x\n    attributes: { a: 1 }\n'),
    ).toEqual(['5:22 steps[0].attributes.a: expected string, received number'])
    expect(problems('name: x\nsteps:\n  - put: sns://t\n  body: [\n')[0]).toMatch(/^4:\d+ /)
    expect(problems('- a\n- b\n')).toEqual(['1:1 a scenario is a map with name and steps'])
    expect(problems('name: x\nname: y\nsteps: [{ sleep: 1s }]\n')[0]).toMatch(/^2:1 .*[Uu]nique/)
  })

  it('ignores top-level x- keys, so they can hold anchors', () => {
    const text = 'name: a\nx-wait: &wait\n  sleep: 1s\nsteps:\n  - *wait\n  - *wait\n'
    expect(parseScenario(text, 'a.yaml').scenario?.steps.map((s) => s.id)).toEqual([
      'step1',
      'step2',
    ])
    expect(problems('name: a\nextra: 1\nsteps: [{ sleep: 1s }]\n')[0]).toMatch(
      /^2:1 unknown field "extra"; a scenario takes name, description,/,
    )
  })

  it('checks references: earlier steps, declared dyes, known fields', () => {
    expect(
      problems(`name: refs
dyes: { order: {} }
fixtures:
  - id: a
    create: { call: POST /a }
    delete: { call: "DELETE /a/\${fixtures.a.id}" }
  - id: b
    create: { call: "POST /b/\${fixtures.a.id}/\${fixtures.b.id}" }
steps:
  - id: first
    call: "GET /x/\${steps.second.body}"
  - id: second
    call: "GET /\${dyes.sku}/\${run.name}/\${environment.zone}/\${env.A.B}"
cleanup:
  - call: "DELETE /\${steps.second.body.id}"
`),
    ).toEqual([
      `8:21 fixtures[1].create.call: \${fixtures.b.id}: there's no earlier fixture "b". Fixtures: a`,
      `11:11 steps[0].call: \${steps.second.body}: step "second" runs later, so its result doesn't exist yet`,
      `13:11 steps[1].call: \${dyes.sku}: there's no dye "sku". Dyes: order`,
      '13:11 steps[1].call: ${run.name}: use ${run.id} or ${run.short}',
      '13:11 steps[1].call: ${environment.zone}: use ${environment.name}, .region or .accountId',
      '13:11 steps[1].call: ${env.A.B}: name one environment variable, like ${env.API_TOKEN}',
    ])
  })

  it('needs flow: for flow names, and checks them against the flow', () => {
    expect(problems('name: x\nsteps:\n  - put: ordersIn\n    body: {}\n')).toEqual([
      '3:10 steps[0].put: "ordersIn" is a flow name, so the scenario needs flow: (or write a target like sns://ordersIn)',
    ])
    const loaded = parseScenario(
      'name: x\nflow: orders\nsteps:\n  - put: ordersIn\n    body: {}\n  - reach: storred\n',
      'flow.yaml',
    )
    expect(loaded.problems).toEqual([])
    const orders = defineFlow('orders', {
      sources: { ordersIn: kinesis.stream('orders-in') },
      checkpoints: {
        stored: dynamodb.table('orders', { key: ({ dye }) => ({ id: dye }) }),
        reserved: sns.topic('events', { correlate: '$.body.id' }),
      },
    })
    const scenario = loaded.scenario as NonNullable<typeof loaded.scenario>
    const found = (flows: Map<string, typeof orders>) =>
      checkFlowNames(scenario, flows).map((p: Problem) => `${p.line}:${p.col} ${p.message}`)
    expect(found(new Map([['orders', orders]]))).toEqual([
      '6:5 steps[1].reach: "storred" isn\'t a checkpoint in flow "orders". Checkpoints: stored, reserved',
    ])
    expect(found(new Map())).toEqual([
      `1:1 flow: "orders" isn't one of the config's flows (none; add their modules to the config's flows globs)`,
    ])
  })

  it('reads request lines, and reserves OpenAPI operation calls for 0.2', () => {
    expect(parseRequestLine('get /skus/1')).toEqual({ method: 'GET', target: '/skus/1' })
    expect(parseRequestLine('POST  https://x.example/a b')).toEqual({
      method: 'POST',
      target: 'https://x.example/a b',
    })
    expect(parseRequestLine('inventory.getSku')).toMatchObject({
      problem: expect.stringContaining('arrives in 0.2'),
    })
    expect(parseRequestLine('FETCH /x')).toMatchObject({
      problem: expect.stringContaining("isn't an HTTP method"),
    })
    expect(parseRequestLine('/skus')).toMatchObject({
      problem: expect.stringContaining('must be a method and a path'),
    })
  })
})
