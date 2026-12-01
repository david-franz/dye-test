import { glob } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createJiti } from 'jiti'
import { DyeConfigError } from './errors'
import { type Flow, isFlow } from './flow'

/**
 * Loads every flow exported by the modules matching the config's `flows` globs, by name. Sweep uses
 * it to find topics with orphaned tap subscriptions; YAML `flow:` uses it to resolve names (M4).
 */
export async function loadFlowRegistry(
  patterns: readonly string[],
  root: string,
): Promise<Map<string, Flow>> {
  const registry = new Map<string, Flow>()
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
        throw new DyeConfigError(`Couldn't load flows from ${file}: ${(error as Error).message}`, {
          cause: error,
        })
      }
      for (const value of Object.values(exports ?? {})) {
        if (!isFlow(value)) continue
        const previous = where.get(value.name)
        if (previous && previous !== file) {
          throw new DyeConfigError(
            `Two flows are named "${value.name}": in ${previous} and ${file}.`,
          )
        }
        registry.set(value.name, value)
        where.set(value.name, file)
      }
    }
  }
  return registry
}
