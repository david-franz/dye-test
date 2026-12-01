import { glob } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createJiti } from 'jiti'
import { DyeConfigError } from '../errors'
import { type Fixture, isFixture } from './fixture'

/**
 * Loads every fixture exported by the modules matching the config's `fixtures` globs, by name.
 * Sweep uses this to find delete hooks for dead runs; YAML `use:` will too (M4).
 */
export async function loadFixtureRegistry(
  patterns: readonly string[],
  root: string,
): Promise<Map<string, Fixture>> {
  const registry = new Map<string, Fixture>()
  const where = new Map<string, string>()
  for (const pattern of patterns) {
    for await (const match of glob(pattern, { cwd: root })) {
      const file = resolve(root, match)
      let exports: Record<string, unknown>
      try {
        exports = (await createJiti(file, { moduleCache: false }).import(file)) as Record<
          string,
          unknown
        >
      } catch (error) {
        throw new DyeConfigError(
          `Couldn't load fixtures from ${file}: ${(error as Error).message}`,
          { cause: error },
        )
      }
      for (const value of Object.values(exports ?? {})) {
        if (!isFixture(value)) continue
        const previous = where.get(value.name)
        if (previous && previous !== file) {
          throw new DyeConfigError(
            `Two fixtures are named "${value.name}": in ${previous} and ${file}.`,
          )
        }
        registry.set(value.name, value)
        where.set(value.name, file)
      }
    }
  }
  return registry
}
