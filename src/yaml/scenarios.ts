import { glob, stat } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import type { Flow } from '../core/flow'
import { parseTarget } from '../core/uri'
import type { LoadedScenario, Problem } from './load'

/** Where `dye run` and `dye validate` look when given no paths (spec §4.2, §17). */
export const DEFAULT_SCENARIOS = ['**/*.dye.yaml']

const skipped = (entry: unknown) => {
  const name = typeof entry === 'string' ? basename(entry) : (entry as { name?: string }).name
  return name === 'node_modules' || name === '.git' || name === '.dye'
}

/**
 * The scenario files to load, absolute and sorted. Each input is a file, a directory (searched for
 * `*.dye.yaml`) or a glob. With no inputs, the config's `scenarios` globs, else the default.
 */
export async function findScenarioFiles(
  inputs: readonly string[],
  options: { cwd: string; patterns?: readonly string[] | undefined },
): Promise<string[]> {
  const files = new Set<string>()
  const search = async (pattern: string, cwd: string) => {
    for await (const match of glob(pattern, { cwd, exclude: skipped }))
      files.add(resolve(cwd, match))
  }
  if (inputs.length === 0) {
    for (const pattern of options.patterns ?? DEFAULT_SCENARIOS) await search(pattern, options.cwd)
  }
  for (const input of inputs) {
    const full = resolve(options.cwd, input)
    const info = await stat(full).catch(() => undefined)
    if (info?.isFile()) files.add(full)
    else if (info?.isDirectory()) await search('**/*.dye.yaml', full)
    else await search(input, options.cwd)
  }
  return [...files].sort()
}

/**
 * Checks a scenario's flow names against its flow (spec §8.2): sources for `put`, checkpoints for
 * `reach` and `never`. Returns problems at each step.
 */
export function checkFlowNames(
  scenario: LoadedScenario,
  flows: ReadonlyMap<string, Flow>,
): Problem[] {
  const problems: Problem[] = []
  const at = (line: number, col: number, message: string) => {
    problems.push({ file: scenario.file, line, col, message })
  }
  const named = [...scenario.steps, ...scenario.cleanup].filter(
    (step) =>
      (step.kind === 'put' || step.kind === 'reach' || step.kind === 'never') &&
      parseTarget(String(step.fields[step.kind])) === undefined,
  )
  if (!scenario.flow) return problems
  const flow = flows.get(scenario.flow)
  if (!flow) {
    const known = [...flows.keys()]
    at(
      1,
      1,
      `flow: "${scenario.flow}" isn't one of the config's flows (${known.length > 0 ? known.join(', ') : "none; add their modules to the config's flows globs"})`,
    )
    return problems
  }
  for (const step of named) {
    const name = String(step.fields[step.kind])
    const pool = step.kind === 'put' ? flow.sources : flow.checkpoints
    if (!Object.hasOwn(pool, name)) {
      const what = step.kind === 'put' ? 'source' : 'checkpoint'
      at(
        step.at.line,
        step.at.col,
        `${step.section}[${step.index}].${step.kind}: "${name}" isn't a ${what} in flow "${flow.name}". ${what === 'source' ? 'Sources' : 'Checkpoints'}: ${Object.keys(pool).join(', ') || 'none'}`,
      )
    }
  }
  return problems
}

/** Scenarios with every tag asked for, and a name containing `grep` (spec §13.2). */
export function selectScenarios(
  scenarios: readonly LoadedScenario[],
  filters: { tags: readonly string[]; grep?: string },
): LoadedScenario[] {
  const grep = filters.grep?.toLowerCase()
  return scenarios.filter(
    (s) =>
      filters.tags.every((tag) => s.tags.includes(tag)) &&
      (grep === undefined || s.name.toLowerCase().includes(grep)),
  )
}
