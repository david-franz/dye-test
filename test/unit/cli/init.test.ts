import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import type { AwsProfile } from '../../../src/aws/profiles'
import { initCommand, type Prompter, terminalPrompter } from '../../../src/cli/commands/init'
import { EXAMPLE_ACCOUNT, IAM_LEVELS, iamPolicyTemplate } from '../../../src/cli/templates'
import { clearConfigCache, loadConfig } from '../../../src/core/config/load'
import { DyeConfigError } from '../../../src/core/errors'
import { parseScenario } from '../../../src/yaml/load'
import { makeTempDir, repoModule, type TempDir } from '../../helpers/temp'

const ROOT = join(import.meta.dirname, '..', '..', '..')
let dir: TempDir

beforeEach(async () => {
  dir = await makeTempDir()
  clearConfigCache()
})
afterEach(async () => {
  await dir.remove()
})

function io() {
  const out: string[] = []
  const err: string[] = []
  return {
    out,
    err,
    io: {
      out: (t: string) => out.push(t),
      err: (t: string) => err.push(t),
      setExitCode: () => {},
    },
  }
}

/** Answers questions in order; a question past the script gets its default. */
function scripted(answers: string[]): Prompter & { questions: string[] } {
  const questions: string[] = []
  return {
    questions,
    async ask(question, defaultAnswer) {
      questions.push(question)
      const answer = answers.shift() ?? ''
      return answer === '' ? defaultAnswer : answer
    },
    close() {},
  }
}

const PROFILES: AwsProfile[] = [
  {
    name: 'acme-dev',
    accountId: '111111111111',
    roleName: 'Developer',
    region: 'ap-southeast-2',
    sso: true,
  },
  { name: 'acme-dev-admin', accountId: '111111111111', roleName: 'Admin', sso: true },
  { name: 'acme-prod', accountId: '999999999999', region: 'us-west-2', sso: true },
  { name: 'default', sso: false },
]

const read = (path: string) => readFile(join(dir.path, path), 'utf8')
const exists = (path: string) =>
  read(path).then(
    () => true,
    () => false,
  )

/** Loads the config init wrote, with `dye-test` pointing at this checkout. */
async function loadWritten() {
  const text = (await read('dye.config.ts')).replace(
    "from 'dye-test'",
    `from ${repoModule('src/index')}`,
  )
  const file = join(dir.path, 'checked.config.ts')
  await writeFile(file, text)
  return (await loadConfig({ file })).config
}

describe('dye init --yes', () => {
  it('writes a config with a local environment, an example scenario and the .gitignore line', async () => {
    const out = io()
    await initCommand({ yes: true }, out.io, { cwd: dir.path, profiles: async () => PROFILES })

    const config = await loadWritten()
    // Accounts are only added when named: --yes never puts an account in the guard's list.
    expect(config.environments).toEqual({
      local: { region: 'us-east-1', localstack: true, createTaps: true, vars: { stage: 'local' } },
    })
    expect(config.defaultEnvironment).toBe('local')
    expect(config.allowedAccounts).toEqual([])
    expect(config.scenarios).toEqual(['e2e/**/*.dye.yaml'])
    expect(config.flows).toBeUndefined()

    const scenario = parseScenario(await read('e2e/example.dye.yaml'), 'example.dye.yaml')
    expect(scenario.problems).toEqual([])
    expect(scenario.scenario?.steps.map((s) => s.kind)).toEqual(['put', 'eventually'])

    expect(await read('.gitignore')).toBe(
      "# dye-test's machine-local files: state, ledgers, run reports\n.dye/\n",
    )
    const compose = parseYaml(await read('docker-compose.localstack.yml'))
    expect(compose.services.localstack.image).toBe('localstack/localstack:4.14.0')
    expect(await exists('vitest.e2e.config.ts')).toBe(false)
    expect(await exists('dye-test-read.json')).toBe(false)
    expect(out.out.join('\n')).toContain(
      'Wrote dye.config.ts, e2e/example.dye.yaml, .gitignore, docker-compose.localstack.yml.',
    )
  })

  it('skips files that exist, and leaves a .gitignore that already has .dye/', async () => {
    await dir.write('dye.config.ts', '// mine\n')
    await dir.write('.gitignore', 'node_modules\n.dye/\n')
    const out = io()
    await initCommand({ yes: true }, out.io, { cwd: dir.path, profiles: async () => [] })
    expect(await read('dye.config.ts')).toBe('// mine\n')
    expect(await read('.gitignore')).toBe('node_modules\n.dye/\n')
    expect(out.out).toContain('  skipped dye.config.ts (it exists)')
  })

  it('appends to a .gitignore without a trailing newline', async () => {
    await dir.write('.gitignore', 'node_modules')
    await initCommand({ yes: true }, io().io, { cwd: dir.path, profiles: async () => [] })
    expect(await read('.gitignore')).toMatch(/^node_modules\n# dye-test's .*\n\.dye\/\n$/)
  })

  it('rejects an unknown --ci', async () => {
    await expect(
      initCommand({ yes: true, ci: 'jenkins' }, io().io, { cwd: dir.path }),
    ).rejects.toThrow(DyeConfigError)
  })
})

describe('dye init, answering questions', () => {
  it('builds environments from profiles, and writes the extras asked for', async () => {
    await dir.write('tsconfig.json', '{}')
    await dir.write(
      'package.json',
      `${JSON.stringify({ name: 'app', devDependencies: { vitest: '^5.0.0' } }, null, 4)}\n`,
    )
    const prompter = scripted([
      'y', // local
      'dev', // account 111111111111
      '', // its region: the profile's
      '', // account 999999999999: skipped
      '', // style: typescript, since there's a tsconfig
      'y', // test:e2e script
      'n', // no docker compose
      'y', // IAM policy
    ])
    const out = io()
    await initCommand({ ci: 'github' }, out.io, {
      cwd: dir.path,
      prompter,
      profiles: async () => PROFILES,
    })
    expect(prompter.questions).toEqual([
      'Add a "local" environment for LocalStack? (Y/n)',
      'Name an environment for account 111111111111 (profiles: acme-dev, acme-dev-admin), or press Enter to skip:',
      'Region for dev? [ap-southeast-2]',
      'Name an environment for account 999999999999 (profiles: acme-prod), or press Enter to skip:',
      'Write tests in TypeScript, or YAML only? (typescript/yaml) [typescript]',
      'Add a test:e2e script to package.json? (Y/n)',
      'Write docker-compose.localstack.yml for LocalStack? (Y/n)',
      'Write the example IAM policies (read and write), with these account ids? (Y/n)',
    ])

    const config = await loadWritten()
    expect(config.environments.dev).toEqual({
      region: 'ap-southeast-2',
      accountId: '111111111111',
      vars: { stage: 'dev' },
    })
    expect(config.allowedAccounts).toEqual(['111111111111'])
    expect(config.flows).toEqual(['e2e/flows/*.ts'])
    expect(config.fixtures).toEqual(['e2e/fixtures/*.ts'])

    expect(await read('vitest.e2e.config.ts')).toContain("globalSetup: ['dye-test/vitest/setup']")
    const pkg = await read('package.json')
    expect(JSON.parse(pkg).scripts).toEqual({
      'test:e2e': 'vitest run --config vitest.e2e.config.ts',
    })
    expect(pkg).toContain('\n    "scripts"') // its 4-space indent is kept
    expect(await exists('docker-compose.localstack.yml')).toBe(false)

    const workflow = parseYaml(await read('.github/workflows/dye-e2e.yml'))
    const steps = workflow.jobs.e2e.steps as { uses?: string; run?: string; with?: unknown }[]
    expect(steps.find((s) => s.uses?.startsWith('aws-actions/'))?.with).toEqual({
      'role-to-assume': 'arn:aws:iam::111111111111:role/Developer',
      'aws-region': 'ap-southeast-2',
    })
    expect(steps.map((s) => s.run)).toContain(
      'npx dye run --env dev --reporter console --reporter junit',
    )

    const readPolicy = await read('dye-test-read.json')
    const writePolicy = await read('dye-test-write.json')
    expect(readPolicy).toContain('arn:aws:kinesis:*:111111111111:stream/*')
    expect(writePolicy).toContain('arn:aws:sqs:*:111111111111:*')
    expect(`${readPolicy}${writePolicy}`).not.toContain('999999999999')
    // Taps are off by default, so init doesn't write their policy.
    expect(await exists('dye-test-taps.json')).toBe(false)
  })

  it('asks before overwriting, and keeps the file when told no', async () => {
    await dir.write('dye.config.ts', '// mine\n')
    await dir.write('e2e/example.dye.yaml', 'name: mine\n')
    const prompter = scripted(['', '', 'n', 'y'])
    await initCommand({}, io().io, { cwd: dir.path, prompter, profiles: async () => [] })
    expect(prompter.questions).toContain('dye.config.ts exists. Overwrite it? (y/N)')
    expect(await read('dye.config.ts')).toBe('// mine\n')
    expect(await read('e2e/example.dye.yaml')).toContain('name: example order is stored')
  })

  it('writes a GitLab job that starts LocalStack, when local is the only environment', async () => {
    await initCommand({ yes: true, ci: 'gitlab' }, io().io, {
      cwd: dir.path,
      profiles: async () => [],
    })
    const job = parseYaml(await read('.gitlab-ci.yml'))['dye-e2e']
    expect(job.services).toEqual([{ name: 'localstack/localstack:4.14.0', alias: 'localstack' }])
    expect(job.variables.AWS_ENDPOINT_URL).toBe('http://localstack:4566')
    expect(job.script).toEqual(['npx dye run --env local --reporter console --reporter junit'])
    expect(job.artifacts.reports.junit).toBe('.dye/runs/junit.xml')
  })

  it('reads answers from a stream, and takes defaults once it ends', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const prompter = terminalPrompter(input, output)
    input.write('first\n\n')
    expect(await prompter.ask('One?', 'a')).toBe('first')
    expect(await prompter.ask('Two?', 'b')).toBe('b')
    const third = prompter.ask('Three?', 'c')
    input.end()
    expect(await third).toBe('c')
    expect(await prompter.ask('Four?', 'd')).toBe('d')
    prompter.close()
  })
})

describe('the example IAM policies', () => {
  const actionsOf = (level: (typeof IAM_LEVELS)[number]) =>
    (
      JSON.parse(iamPolicyTemplate(level, [EXAMPLE_ACCOUNT])).Statement as { Action: string[] }[]
    ).flatMap((s) => s.Action)

  it('are what init writes, for the documentation account', async () => {
    for (const level of IAM_LEVELS) {
      const file = await readFile(join(ROOT, `docs/iam/dye-test-${level}.json`), 'utf8')
      expect(file).toBe(iamPolicyTemplate(level, [EXAMPLE_ACCOUNT]))
    }
  })

  it('give read nothing that writes, and only taps anything that creates (R9)', () => {
    const writes = /:(Put|Send|Publish|Delete|Create|Tag|Subscribe|Unsubscribe|Confirm|Receive)/
    expect(actionsOf('read').filter((a) => writes.test(a))).toEqual([])
    const creates = /^(sqs:CreateQueue|sqs:TagQueue|sns:Subscribe|sns:ConfirmSubscription)$/
    expect([...actionsOf('read'), ...actionsOf('write')].filter((a) => creates.test(a))).toEqual([])
    // Nothing dye-test sends needs SetQueueAttributes: the tap queue's policy is set on creation.
    expect(actionsOf('taps')).not.toContain('sqs:SetQueueAttributes')
  })

  it("together cover every command dye-test's clients may send", async () => {
    const { ALLOWLISTS, iamAction } = await import('../../../src/aws/allowlist')
    const actions = new Set(IAM_LEVELS.flatMap(actionsOf))
    // HeadObject is covered by GetObject, and HeadBucket by ListBucket.
    const covered: Record<string, string> = {
      's3:HeadObject': 's3:GetObject',
      's3:HeadBucket': 's3:ListBucket',
      // Taps delete messages one at a time or in batches: both are sqs:DeleteMessage.
      'sqs:DeleteMessageBatch': 'sqs:DeleteMessage',
    }
    const missing = Object.entries(ALLOWLISTS)
      .flatMap(([service, list]) =>
        Object.keys(list).map((command) => iamAction(service as never, command)),
      )
      .filter((action) => !actions.has(covered[action] ?? action))
    expect(missing).toEqual([])
  })
})
