// biome-ignore-all lint/suspicious/noTemplateCurlyInString: scenarios are full of literal ${…}.
// M4 step 5 against LocalStack: yamlSuite registers scenarios as Vitest tests, in the forks and
// threads pools, next to a TypeScript test, with one tap shared through the broker.

import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DeleteQueueCommand, ListQueuesCommand } from '@aws-sdk/client-sqs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnChild } from '../helpers/children'
import { endpoint, localstackResources, plain, REGION } from '../helpers/localstack'
import { configSource, makeTempDir, type TempDir } from '../helpers/temp'

const ROOT = join(import.meta.dirname, '..', '..')
const res = localstackResources('yamlsuite')
const run = randomBytes(3).toString('hex')
let dir: TempDir
let topic: string

beforeAll(async () => {
  topic = (await res.topic('events')).name
  dir = await makeTempDir()
  await dir.write(
    'dye.config.ts',
    configSource({
      environments: {
        local: { region: REGION, localstack: { endpoint }, createTaps: true, vars: { topic } },
      },
      defaultEnvironment: 'local',
      allowedAccounts: [],
      scenarios: ['e2e/*.dye.yaml'],
      taps: { warmup: '300ms' },
    }),
  )
  await dir.write(
    'e2e/heard.dye.yaml',
    `name: heard
steps:
  - id: sent
    put: sns://\${vars.topic}
    body: { orderId: "\${dye}" }
  - id: heard
    reach: sns://\${vars.topic}
    correlate: $.body.orderId
`,
  )
  await dir.write(
    'e2e/stuck.dye.yaml',
    `name: stuck
steps:
  - id: sent
    put: sns://\${vars.topic}
    body: { orderId: "\${dye}" }
  - id: heard
    reach: sns://\${vars.topic}
    correlate: $.body.missing
    within: 1s
`,
  )
  await dir.write(
    'e2e/elsewhere.dye.yaml',
    'name: only in staging\nenvironments: [staging]\nsteps:\n  - sleep: 1s\n',
  )
  await dir.write('e2e/broken.dye.yaml', 'name: broken\nsteps:\n  - sleep: soon\n')
}, 60_000)

afterAll(async () => {
  for (const pool of ['forks', 'threads']) {
    const { QueueUrls = [] } = await plain.sqs.send(
      new ListQueuesCommand({ QueueNamePrefix: `dyetest-ys${pool[0]}${run}-` }),
    )
    for (const url of QueueUrls) await plain.sqs.send(new DeleteQueueCommand({ QueueUrl: url }))
  }
  await dir?.remove()
  await res.destroy()
})

interface JsonResults {
  testResults: {
    name: string
    assertionResults: { fullName: string; status: string; failureMessages: string[] }[]
  }[]
}

describe('yamlSuite', () => {
  for (const pool of ['forks', 'threads']) {
    it(`registers each scenario as a Vitest test (${pool})`, async () => {
      // Owners are cut to 12 characters (spec §6), so keep it short.
      const owner = `ys${pool[0]}${run}`
      const output = join(dir.path, `results-${pool}.json`)
      const result = await new Promise<{ code: number | null; out: string }>((resolve) => {
        const proc = spawnChild(
          process.execPath,
          [
            join(ROOT, 'node_modules/vitest/vitest.mjs'),
            'run',
            '--config',
            'test/fixtures/yaml-suite/vitest.config.ts',
            '--pool',
            pool,
            '--reporter',
            'json',
            '--outputFile',
            output,
          ],
          {
            cwd: ROOT,
            env: {
              ...process.env,
              DYE_CONFIG: join(dir.path, 'dye.config.ts'),
              DYE_ENV: '',
              DYE_OWNER: owner,
              DYE_CACHE_DIR: dir.path,
              DYE_TEST_BROKER: '',
              YAML_SUITE_TOPIC: topic,
            },
          },
        )
        let out = ''
        proc.stdout.on('data', (chunk) => {
          out += chunk
        })
        proc.stderr.on('data', (chunk) => {
          out += chunk
        })
        proc.on('exit', (code) => resolve({ code, out }))
      })
      const results = JSON.parse(await readFile(output, 'utf8')) as JsonResults
      const tests = Object.fromEntries(
        results.testResults
          .flatMap((file) => file.assertionResults)
          .map((t) => [t.fullName, { status: t.status, failure: t.failureMessages.join('\n') }]),
      )
      expect(Object.keys(tests).sort(), result.out).toEqual([
        'a TypeScript test hears its own message',
        'e2e/broken.dye.yaml',
        'e2e/elsewhere.dye.yaml only in staging',
        'e2e/heard.dye.yaml heard',
        'e2e/stuck.dye.yaml stuck',
      ])
      expect(tests['a TypeScript test hears its own message']?.status, result.out).toBe('passed')
      expect(tests['e2e/heard.dye.yaml heard']?.status, result.out).toBe('passed')
      expect(tests['e2e/stuck.dye.yaml stuck']).toMatchObject({ status: 'failed' })
      expect(tests['e2e/stuck.dye.yaml stuck']?.failure).toContain('stuck between sent and heard')
      expect(tests['e2e/elsewhere.dye.yaml only in staging']?.status).toBe('skipped')
      expect(tests['e2e/broken.dye.yaml']?.failure).toMatch(
        /broken\.dye\.yaml:3:12: steps\[0\]\.sleep: must be a duration/,
      )
      expect(result.code).toBe(1)

      // The YAML and TypeScript files ran in different workers, and shared the broker's one tap.
      const { QueueUrls = [] } = await plain.sqs.send(
        new ListQueuesCommand({ QueueNamePrefix: `dyetest-${owner}-` }),
      )
      expect(QueueUrls).toHaveLength(1)
    }, 120_000)
  }
})
