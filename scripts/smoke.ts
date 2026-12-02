// Checks the package as users get it: `npm run build && npm run smoke`. CI runs it before anything
// is published, so a missing file, a broken export or a bin that doesn't start fails here.
//
// 1. Packs dist/ with `npm pack` and installs the tarball into a new project in a temp directory.
// 2. Imports every entry point, as ESM and as CommonJS.
// 3. Runs `npx dye-test init --yes` and `npx dye validate`, as the README's getting-started does.
// 4. If LocalStack is reachable (AWS_ENDPOINT_URL, else http://localhost:4566), runs a scenario
//    through `npx dye run` that makes its own bucket, puts an object, finds it and cleans up.

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')

function run(command: string, args: string[], cwd: string, env = process.env): string {
  console.log(`$ ${command} ${args.join(' ')}`)
  try {
    return execFileSync(command, args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...env, NO_COLOR: '1' },
    })
  } catch (error) {
    const { stdout, stderr } = error as { stdout?: string; stderr?: string }
    console.error(stdout ?? '', stderr ?? '')
    throw new Error(`smoke: "${command} ${args.join(' ')}" failed`)
  }
}

/**
 * npm, run through Node itself when `npm run smoke` says where npm is, so no shell is involved:
 * Windows won't spawn npm.cmd without one, and a shell would split paths that contain spaces.
 */
function npm(args: string[], cwd: string, env = process.env): string {
  // Under `npm publish --dry-run` (prepublishOnly), npm passes its settings down; the smoke test's
  // own pack and install must really happen.
  const { npm_config_dry_run: _dryRun, npm_config_tag: _tag, ...own } = env
  const cli = process.env.npm_execpath
  return cli ? run(process.execPath, [cli, ...args], cwd, own) : run('npm', args, cwd, own)
}

/** A bin the project installed, the way `npx` finds it. */
function npx(args: string[], cwd: string, env = process.env): string {
  return npm(['exec', '--no', '--', ...args], cwd, env)
}

function check(condition: unknown, message: string): void {
  if (!condition) throw new Error(`smoke: ${message}`)
  console.log(`  ✓ ${message}`)
}

async function localstackUp(endpoint: string): Promise<boolean> {
  try {
    const res = await fetch(`${endpoint}/_localstack/health`, {
      signal: AbortSignal.timeout(3_000),
    })
    return res.ok
  } catch {
    return false
  }
}

const SMOKE_SCENARIO = `name: smoke
steps:
  - id: bucket
    aws: { service: s3, command: CreateBucket, input: { Bucket: "dyetest-smoke-\${run.short}" } }
  - id: put
    put: s3://dyetest-smoke-\${run.short}/\${dye}.json
    body: { orderId: "\${dye}" }
  - id: stored
    reach: s3://dyetest-smoke-\${run.short}/\${dye}.json
    match: { body: { orderId: "\${dye}" } }
cleanup:
  - aws: { service: s3, command: DeleteBucket, input: { Bucket: "dyetest-smoke-\${run.short}" } }
`

if (!existsSync(join(root, 'dist', 'cli.mjs'))) {
  throw new Error('smoke: build first (npm run build)')
}
const dir = await mkdtemp(join(tmpdir(), 'dye-test-smoke-'))
try {
  const packed = npm(['pack', '--pack-destination', dir, '--silent'], root).trim()
  const tarball = join(dir, packed.split('\n').at(-1) ?? '')
  const project = join(dir, 'project')
  await mkdir(project)
  await writeFile(join(project, 'package.json'), '{ "name": "smoke", "private": true }\n')
  npm(['install', '--no-audit', '--no-fund', tarball], project)
  check(
    existsSync(join(project, 'node_modules', '.bin', 'dye')),
    'the dye and dye-test bins are installed',
  )

  console.log('\nentry points')
  const entries = [
    'dye-test',
    'dye-test/aws',
    'dye-test/vitest/setup',
    'dye-test/jest/setup',
    'dye-test/jest/teardown',
  ]
  const esm = entries.map((e) => `await import('${e}')`).join(';')
  run(process.execPath, ['--input-type=module', '-e', esm], project)
  check(true, `ESM imports: ${entries.join(', ')}`)
  const cjs = entries.map((e) => `require('${e}')`).join(';')
  run(process.execPath, ['-e', cjs], project)
  check(true, 'CommonJS requires of the same')
  const exported = run(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "const m = await import('dye-test'); console.log(Object.keys(m).sort().join(','))",
    ],
    project,
  )
  for (const name of ['defineConfig', 'defineFixture', 'defineFlow', 'dye']) {
    check(exported.split(',').includes(name), `dye-test exports ${name}`)
  }
  check(
    existsSync(join(project, 'node_modules', 'dye-test', 'schema', 'scenario.json')),
    'the scenario JSON Schema ships',
  )
  for (const file of [
    'docs/guide/README.md',
    'docs/iam/dye-test-read.json',
    'skills/dye-test/SKILL.md',
  ]) {
    check(
      existsSync(join(project, 'node_modules', 'dye-test', ...file.split('/'))),
      `${file} ships`,
    )
  }

  console.log('\ngetting started')
  // No ~/.aws here: init offers LocalStack only, as on a machine with no AWS profiles.
  const home = join(dir, 'home')
  await mkdir(home)
  const env = { ...process.env, HOME: home, USERPROFILE: home, AWS_CONFIG_FILE: join(home, 'none') }
  npx(['dye-test', 'init', '--yes'], project, env)
  check(existsSync(join(project, 'dye.config.ts')), 'init --yes writes dye.config.ts')
  check(
    existsSync(join(project, 'e2e', 'example.dye.yaml')),
    'init --yes writes an example scenario',
  )
  check(npx(['dye', 'validate'], project).includes('1 scenario valid.'), 'dye validate passes')

  const endpoint = process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566'
  if (await localstackUp(endpoint)) {
    console.log(`\na scenario against LocalStack at ${endpoint}`)
    await writeFile(join(project, 'e2e', 'smoke.dye.yaml'), SMOKE_SCENARIO)
    const out = npx(['dye', 'run', 'e2e/smoke.dye.yaml', '--env', 'local'], project)
    check(out.includes('1 scenario: 1 passed'), 'dye run passes: bucket, put, reach, cleanup')
  } else {
    console.log(`\nLocalStack isn't reachable at ${endpoint}: skipped the dye run check.`)
  }
  console.log('\nsmoke passed')
} finally {
  await rm(dir, { recursive: true, force: true })
}
