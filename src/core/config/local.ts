import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { DyeConfigError } from '../errors'
import { formatIssues } from './schema'

/** `.dye/` next to the config file: machine-local, gitignored (spec §4.1). */
export function dyeDir(root: string): string {
  return join(root, '.dye')
}

const stateSchema = z.object({ environment: z.string().optional() }).strict()
export type LocalState = z.infer<typeof stateSchema>

const overridesSchema = z
  .object({
    owner: z.string().min(1).optional(),
    profiles: z
      .record(z.string().regex(/^\d{12}$/, 'keys must be 12-digit account ids'), z.string().min(1))
      .optional(),
  })
  .strict()
export type LocalOverrides = z.infer<typeof overridesSchema>

export async function readLocalState(root: string): Promise<LocalState> {
  return readJson(join(dyeDir(root), 'state.json'), stateSchema, '')
}

export async function writeLocalState(root: string, state: LocalState): Promise<void> {
  await mkdir(dyeDir(root), { recursive: true })
  await writeFile(join(dyeDir(root), 'state.json'), `${JSON.stringify(state, null, 2)}\n`)
}

/**
 * Personal overrides. Only `owner` and `profiles` are allowed, so tests can't behave differently
 * on different machines (spec §4.3).
 */
export async function readLocalOverrides(root: string): Promise<LocalOverrides> {
  return readJson(
    join(dyeDir(root), 'local.json'),
    overridesSchema,
    '\nOnly personal settings go in .dye/local.json: "owner", and "profiles" (account id → AWS profile).',
  )
}

async function readJson<T>(file: string, schema: z.ZodType<T>, extraHint: string): Promise<T> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return schema.parse({})
    throw error
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw new DyeConfigError(`${file} isn't valid JSON: ${(error as Error).message}`)
  }
  const result = schema.safeParse(value)
  if (!result.success) {
    throw new DyeConfigError(`${file} isn't valid:\n${formatIssues(result.error)}${extraHint}`)
  }
  return result.data
}
