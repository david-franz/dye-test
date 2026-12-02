import { existsSync } from 'node:fs'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { type AwsProfile, readProfiles } from '../../aws/profiles'
import { DyeConfigError } from '../../core/errors'
import type { CliIo } from '../io'
import {
  configTemplate,
  exampleScenarioTemplate,
  githubWorkflowTemplate,
  gitlabCiTemplate,
  type InitEnvironment,
  type InitStyle,
  iamPolicyTemplate,
  localstackComposeTemplate,
  vitestConfigTemplate,
} from '../templates'

export interface InitOptions {
  yes?: boolean
  ci?: string
}

/** Asks one question; a blank answer is the default. */
export interface Prompter {
  ask(question: string, defaultAnswer: string): Promise<string>
  close(): void
}

export interface InitDeps {
  cwd?: string
  /** Default: the terminal. Unused with --yes. */
  prompter?: Prompter
  /** Default: ~/.aws/config and ~/.aws/credentials. */
  profiles?: () => Promise<AwsProfile[]>
}

const CI = ['github', 'gitlab'] as const
const NAME = /^[A-Za-z][\w-]*$/

/** Questions on stdin and stdout. Once input ends, every question gets its default. */
export function terminalPrompter(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Prompter {
  const rl = createInterface({ input, terminal: false })
  const lines: string[] = []
  const waiting: ((line: string | undefined) => void)[] = []
  let closed = false
  rl.on('line', (line) => {
    const next = waiting.shift()
    if (next) next(line)
    else lines.push(line)
  })
  rl.on('close', () => {
    closed = true
    for (const next of waiting.splice(0)) next(undefined)
  })
  return {
    async ask(question, defaultAnswer) {
      output.write(`${question} `)
      const line =
        lines.length > 0
          ? lines.shift()
          : closed
            ? undefined
            : await new Promise<string | undefined>((resolve) => waiting.push(resolve))
      if (line === undefined) output.write('\n')
      const answer = (line ?? '').trim()
      return answer === '' ? defaultAnswer : answer
    },
    close: () => rl.close(),
  }
}

/** Accounts from the profiles, each with the names and region of the profiles that reach it. */
function accountsOf(profiles: readonly AwsProfile[]) {
  const accounts = new Map<string, { profiles: string[]; region?: string; roleName?: string }>()
  for (const profile of profiles) {
    if (!profile.accountId) continue
    const entry = accounts.get(profile.accountId) ?? { profiles: [] }
    entry.profiles.push(profile.name)
    entry.region ??= profile.region
    entry.roleName ??= profile.roleName
    accounts.set(profile.accountId, entry)
  }
  return accounts
}

/**
 * `dye init` (spec §13.1): asks about environments and style, then writes the config, an example
 * scenario, the `.gitignore` line, and the extras asked for. It never overwrites a file without
 * asking; with --yes it takes every default and skips files that exist.
 */
export async function initCommand(
  options: InitOptions,
  io: CliIo,
  deps: InitDeps = {},
): Promise<void> {
  if (options.ci !== undefined && !(CI as readonly string[]).includes(options.ci)) {
    throw new DyeConfigError(`--ci is github or gitlab, got "${options.ci}".`)
  }
  const cwd = deps.cwd ?? process.cwd()
  const prompter = options.yes ? undefined : (deps.prompter ?? terminalPrompter())
  const ask = async (question: string, defaultAnswer: string) =>
    prompter ? prompter.ask(question, defaultAnswer) : defaultAnswer
  const confirm = async (question: string, yes: boolean) =>
    /^y/i.test(await ask(`${question} ${yes ? '(Y/n)' : '(y/N)'}`, yes ? 'y' : 'n'))

  try {
    // 1. Environments.
    const environments: InitEnvironment[] = []
    if (await confirm('Add a "local" environment for LocalStack?', true)) {
      environments.push({ name: 'local', region: 'us-east-1', localstack: true })
    }
    const profiles = await (deps.profiles ?? readProfiles)().catch(() => [])
    for (const [accountId, account] of accountsOf(profiles)) {
      const name = await ask(
        `Name an environment for account ${accountId} (profiles: ${account.profiles.join(', ')}), or press Enter to skip:`,
        '',
      )
      if (name === '') continue
      if (!NAME.test(name) || environments.some((env) => env.name === name)) {
        io.err(`  "${name}" isn't a usable environment name (letters, digits, - and _), skipped.`)
        continue
      }
      const region = await ask(
        `Region for ${name}? [${account.region ?? 'us-east-1'}]`,
        account.region ?? 'us-east-1',
      )
      environments.push({
        name,
        region,
        accountId,
        ...(account.roleName ? { roleName: account.roleName } : {}),
      })
    }
    if (environments.length === 0) {
      io.out('  No environments chosen, so adding "local" (LocalStack): a config needs one.')
      environments.push({ name: 'local', region: 'us-east-1', localstack: true })
    }

    // 2. Style.
    const packageJson = await readPackageJson(cwd)
    const dependsOn = (name: string) =>
      Boolean(packageJson?.dependencies?.[name] ?? packageJson?.devDependencies?.[name])
    const tsDefault: InitStyle =
      existsSync(join(cwd, 'tsconfig.json')) || dependsOn('typescript') ? 'typescript' : 'yaml'
    const styleAnswer = await ask(
      `Write tests in TypeScript, or YAML only? (typescript/yaml) [${tsDefault}]`,
      tsDefault,
    )
    const style: InitStyle = /^y/i.test(styleAnswer)
      ? 'yaml'
      : /^t/i.test(styleAnswer)
        ? 'typescript'
        : tsDefault

    // 3. Files.
    const written: string[] = []
    const write = async (path: string, content: string) => {
      const full = join(cwd, path)
      if (existsSync(full)) {
        if (!prompter) {
          io.out(`  skipped ${path} (it exists)`)
          return
        }
        if (!(await confirm(`${path} exists. Overwrite it?`, false))) {
          io.out(`  kept ${path}`)
          return
        }
      }
      await mkdir(dirname(full), { recursive: true })
      await writeFile(full, content)
      written.push(path)
    }

    await write('dye.config.ts', configTemplate({ environments, style }))
    await write('e2e/example.dye.yaml', exampleScenarioTemplate())
    if (await ignoreDyeDir(cwd)) written.push('.gitignore')

    if (style === 'typescript' && dependsOn('vitest')) {
      await write('vitest.e2e.config.ts', vitestConfigTemplate())
      const scripts = packageJson?.scripts ?? {}
      if (
        packageJson &&
        !scripts['test:e2e'] &&
        (await confirm('Add a test:e2e script to package.json?', true))
      ) {
        await addScript(cwd, 'test:e2e', 'vitest run --config vitest.e2e.config.ts')
        written.push('package.json')
      }
    }

    const local = environments.find((env) => env.localstack)
    if (local && (await confirm('Write docker-compose.localstack.yml for LocalStack?', true))) {
      await write('docker-compose.localstack.yml', localstackComposeTemplate())
    }
    if (options.ci) {
      const target = environments.find((env) => env.accountId) ?? local ?? environments[0]
      if (target) {
        if (options.ci === 'github') {
          await write('.github/workflows/dye-e2e.yml', githubWorkflowTemplate(target))
        } else {
          await write('.gitlab-ci.yml', gitlabCiTemplate(target))
        }
      }
    }
    const accounts = environments.flatMap((env) => (env.accountId ? [env.accountId] : []))
    if (
      accounts.length > 0 &&
      (await confirm(
        'Write the example IAM policies (read and write), with these account ids?',
        true,
      ))
    ) {
      // Taps are off by default, so their policy is only in docs/iam, for whoever turns them on.
      for (const level of ['read', 'write'] as const) {
        await write(`dye-test-${level}.json`, iamPolicyTemplate(level, [...new Set(accounts)]))
      }
    }

    io.out(written.length > 0 ? `\nWrote ${written.join(', ')}.` : '\nNothing written.')
    io.out(
      [
        '',
        'Next:',
        '  npx dye validate     check the scenarios',
        ...(accounts.length > 0 ? ['  npx dye login <env>  sign in to an AWS environment'] : []),
        ...(local ? ['  docker compose -f docker-compose.localstack.yml up -d --wait'] : []),
        '  npx dye doctor       check the environment is ready to test against',
        '  npx dye run          run the scenarios',
      ].join('\n'),
    )
  } finally {
    prompter?.close()
  }
}

interface PackageJson {
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

async function readPackageJson(cwd: string): Promise<PackageJson | undefined> {
  try {
    return JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8')) as PackageJson
  } catch {
    return undefined
  }
}

/** Adds `.dye/` to .gitignore unless it's there. Returns whether the file changed. */
async function ignoreDyeDir(cwd: string): Promise<boolean> {
  const file = join(cwd, '.gitignore')
  const text = await readFile(file, 'utf8').catch(() => undefined)
  if (text !== undefined && /^\/?\.dye\/?\s*$/m.test(text)) return false
  const prefix = text === undefined || text === '' || text.endsWith('\n') ? '' : '\n'
  await appendFile(
    file,
    `${prefix}# dye-test's machine-local files: state, ledgers, run reports\n.dye/\n`,
  )
  return true
}

/** Adds a script to package.json, keeping its indentation. */
async function addScript(cwd: string, name: string, command: string): Promise<void> {
  const file = join(cwd, 'package.json')
  const text = await readFile(file, 'utf8')
  const indent = text.match(/^[ \t]+(?=")/m)?.[0] ?? '  '
  const json = JSON.parse(text) as PackageJson
  json.scripts = { ...json.scripts, [name]: command }
  await writeFile(file, `${JSON.stringify(json, null, indent)}\n`)
}
