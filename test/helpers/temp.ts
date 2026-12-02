import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

export interface TempDir {
  path: string
  write(relative: string, content: string): Promise<string>
  remove(): Promise<void>
}

/** A throwaway directory under the OS temp folder. */
export async function makeTempDir(prefix = 'dye-test-'): Promise<TempDir> {
  const path = await mkdtemp(join(tmpdir(), prefix))
  return {
    path,
    async write(relative, content) {
      const file = join(path, relative)
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, content)
      return file
    },
    remove: () => rm(path, { recursive: true, force: true }),
  }
}

/** A `dye.config.ts` exporting `config`. Functions can't be JSON, so pass extra source if needed. */
export function configSource(config: unknown, extra = ''): string {
  return `const config: Record<string, unknown> = ${JSON.stringify(config, null, 2)}\n${extra}\nexport default config\n`
}

export const BASIC_CONFIG = {
  environments: {
    local: { region: 'us-east-1', localstack: true, vars: { stage: 'local' } },
    dev: { region: 'ap-southeast-2', accountId: '111111111111', vars: { stage: 'dev' } },
  },
  defaultEnvironment: 'local',
  allowedAccounts: ['111111111111'],
}

/** This checkout's root. */
const REPO = join(import.meta.dirname, '..', '..')

/**
 * A quoted module specifier for a file in this checkout, to write into generated source:
 * `import { x } from ${repoModule('src/index')}`. Forward slashes, because a Windows path's
 * backslashes would read as escape sequences inside a string literal (`D:\a\dye` → `D:adye`).
 */
export function repoModule(path: string): string {
  return JSON.stringify(join(REPO, path).replaceAll('\\', '/'))
}
