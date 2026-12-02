// biome-ignore-all lint/suspicious/noTemplateCurlyInString: scenarios are full of literal ${…}.
// M4 step 3 against LocalStack: `dye run` as a real CLI process, with its exit codes, reports, and
// cleanup after Ctrl-C.

import type { ChildProcess } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { HeadObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnChild } from '../helpers/children'
import { endpoint, localstackResources, plain, REGION } from '../helpers/localstack'
import { configSource, makeTempDir, type TempDir } from '../helpers/temp'

const ROOT = join(import.meta.dirname, '..', '..')
const res = localstackResources('clirun')
let dir: TempDir
let topic: string
let bucket: string

beforeAll(async () => {
  topic = (await res.topic('events')).name
  bucket = await res.bucket('uploads')
  dir = await makeTempDir()
  await dir.write(
    'dye.config.ts',
    configSource({
      environments: {
        local: {
          region: REGION,
          localstack: { endpoint },
          createTaps: true,
          vars: { topic, bucket },
        },
      },
      defaultEnvironment: 'local',
      allowedAccounts: [],
      taps: { warmup: '300ms' },
    }),
  )
  await dir.write(
    'e2e/pass.dye.yaml',
    `name: heard
tags: [smoke]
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
    'e2e/fail.dye.yaml',
    `name: never heard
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
    'slow/slow.dye.yaml',
    `name: slow
steps:
  - id: upload
    put: s3://\${vars.bucket}/slow/\${dye}.json
    body: { at: "\${run.id}" }
  - sleep: 1m
`,
  )
  await dir.write('broken/broken.dye.yaml', 'name: broken\nsteps:\n  - sleep: soon\n')
}, 60_000)

afterAll(async () => {
  await dir?.remove()
  await res.destroy()
})

interface Finished {
  code: number | null
  stdout: string
  stderr: string
}

function dye(args: string[]): { child: ChildProcess; done: Promise<Finished> } {
  const child = spawnChild(
    process.execPath,
    ['--import', 'jiti/register', 'src/cli/index.ts', 'run', ...args],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        DYE_CONFIG: join(dir.path, 'dye.config.ts'),
        DYE_ENV: '',
        DYE_OWNER: 'clirun',
        DYE_CACHE_DIR: dir.path,
        DYE_TEST_BROKER: '',
        CI: '1',
      },
    },
  )
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk) => {
    stdout += chunk
  })
  child.stderr?.on('data', (chunk) => {
    stderr += chunk
  })
  const done = new Promise<Finished>((resolve) => {
    child.on('exit', (code) => resolve({ code, stdout, stderr }))
  })
  return { child, done }
}

describe('dye run', () => {
  it('runs every scenario, prints traces and a summary, and exits 1 when one fails', async () => {
    const out = join(dir.path, 'out')
    const result = await dye([
      join(dir.path, 'e2e'),
      '--out',
      out,
      '--reporter',
      'console,junit,json',
    ]).done
    expect(result.code, result.stderr).toBe(1)
    expect(result.stdout).toMatch(/^dye {2}env=local {2}account=000000000000/)
    expect(result.stdout).toContain('✓ heard')
    expect(result.stdout).toContain('✗ never heard')
    expect(result.stdout).toContain('stuck between sent and heard')
    expect(result.stdout).toMatch(
      /error: step heard \(.*fail\.dye\.yaml:6:5\): reach "heard" not reached within 1s/,
    )
    expect(result.stdout).toMatch(/2 scenarios: 1 passed, 1 failed in /)

    const files = await readdir(out)
    expect(files.filter((f) => f.startsWith('clirun-') && f.endsWith('.json'))).toHaveLength(2)
    const junit = await readFile(join(out, 'junit.xml'), 'utf8')
    expect(junit).toContain('tests="2" failures="1"')
    expect(junit).toContain(
      '<failure message="stuck between sent and heard" type="DyeTimeoutError">',
    )
    const summary = JSON.parse(await readFile(join(out, 'report.json'), 'utf8'))
    expect(
      summary.scenarios.map((s: { file: string; status: string }) => [s.file, s.status]).sort(),
    ).toEqual([
      ['e2e/fail.dye.yaml', 'failed'],
      ['e2e/pass.dye.yaml', 'passed'],
    ])
  }, 60_000)

  it('selects by tag, writes reports to .dye/runs by default, and exits 0', async () => {
    const result = await dye([join(dir.path, 'e2e'), '--tag', 'smoke', '--trace', 'failures']).done
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toMatch(/✓ heard {3}run=\w+ {2}env=local/)
    expect(result.stdout).not.toContain('taps ')
    expect(result.stdout).toContain('1 scenario: 1 passed in ')
    expect(await readdir(join(dir.path, '.dye', 'runs'))).toHaveLength(1)
  }, 60_000)

  it('runs nothing, and exits 2, when a scenario is invalid', async () => {
    const result = await dye([join(dir.path, 'e2e'), join(dir.path, 'broken')]).done
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("some scenarios aren't valid, so none were run")
    expect(result.stderr).toMatch(/broken\.dye\.yaml:3:12: steps\[0\]\.sleep: must be a duration/)
    expect(result.stdout).not.toContain('✓')
  }, 60_000)

  it('cleans up when interrupted, and exits 130', async () => {
    const run = dye([join(dir.path, 'slow')])
    // Wait until the scenario has written its object, then press Ctrl-C.
    let key: string | undefined
    for (let i = 0; i < 100 && !key; i++) {
      const listing = await plain.s3.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: 'slow/',
        }),
      )
      key = listing.Contents?.[0]?.Key
      if (!key) await new Promise((resolve) => setTimeout(resolve, 100))
    }
    expect(key).toBeDefined()
    run.child.kill('SIGINT')
    const result = await run.done
    expect(result.code).toBe(130)
    expect(result.stderr).toContain('interrupted; cleaning up')
    const status = await plain.s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key })).then(
      () => 200,
      (e: { $metadata?: { httpStatusCode?: number } }) => e.$metadata?.httpStatusCode,
    )
    expect(status).toBe(404)
  }, 60_000)
})
