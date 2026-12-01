import { existsSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { createJiti } from 'jiti'
import { DyeConfigError } from '../errors'
import { type DyeConfig, parseConfig } from './schema'

export const CONFIG_NAMES = ['dye.config.ts', 'dye.config.mts', 'dye.config.js', 'dye.config.mjs']

export interface LoadedConfig {
  config: DyeConfig
  file: string
  /** The folder holding the config, where `.dye/` lives. */
  root: string
}

/** `DYE_CONFIG` / `--config`, else the nearest `dye.config.*` searching up from `cwd`. */
export function findConfigFile(
  options: { cwd?: string; file?: string; env?: NodeJS.ProcessEnv } = {},
): string {
  const cwd = options.cwd ?? process.cwd()
  const explicit = options.file ?? (options.env ?? process.env).DYE_CONFIG
  if (explicit) {
    const file = isAbsolute(explicit) ? explicit : resolve(cwd, explicit)
    if (!existsSync(file)) throw new DyeConfigError(`The config file ${file} doesn't exist.`)
    return file
  }
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    for (const name of CONFIG_NAMES) {
      const file = join(dir, name)
      if (existsSync(file)) return file
    }
    if (dirname(dir) === dir) break
  }
  throw new DyeConfigError(`No dye.config.ts found in ${cwd} or any folder above it.`, {
    hint: 'Run "npx dye-test init" to create one, or point DYE_CONFIG at it.',
  })
}

const cache = new Map<string, Promise<LoadedConfig>>()

/** Loads, validates and caches (per process) the config. TypeScript is loaded with jiti. */
export function loadConfig(
  options: { cwd?: string; file?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<LoadedConfig> {
  const file = findConfigFile(options)
  let loading = cache.get(file)
  if (!loading) {
    loading = importConfig(file)
    cache.set(file, loading)
  }
  return loading
}

/** Forgets cached configs. For tests and the CLI's long-running commands. */
export function clearConfigCache(): void {
  cache.clear()
}

async function importConfig(file: string): Promise<LoadedConfig> {
  let value: unknown
  try {
    // Created from the config's own path, so no import.meta is needed (works in the CJS build too).
    const jiti = createJiti(file, { moduleCache: false })
    value = await jiti.import(file, { default: true })
  } catch (error) {
    throw new DyeConfigError(`Couldn't load ${file}: ${(error as Error).message}`, { cause: error })
  }
  return { config: parseConfig(value, file), file, root: dirname(file) }
}
