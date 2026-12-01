import { findConfigFile, type LoadedConfig, loadConfig } from '../../core/config/load'
import type { Flow } from '../../core/flow'
import { loadFlowRegistry } from '../../core/flow-registry'
import { formatProblems, loadScenarioFile, type Problem } from '../../yaml/load'
import { checkFlowNames, findScenarioFiles } from '../../yaml/scenarios'
import type { CliIo } from '../io'
import type { GlobalOptions } from './env'

/**
 * `dye validate [paths…]` (spec §8.6, §13): checks scenarios against the format, with each problem's
 * file, line and column. No AWS calls and no credentials, so it suits a pre-commit hook. Flow names
 * are checked when the config lists flows.
 */
export async function validate(
  paths: readonly string[],
  io: CliIo,
  globals: GlobalOptions,
  cwd = process.cwd(),
): Promise<void> {
  const config = await optionalConfig(globals, cwd)
  const files = await findScenarioFiles(paths, {
    cwd: config?.root ?? cwd,
    patterns: config?.config.scenarios,
  })
  if (paths.length > 0 && files.length === 0) {
    io.err(`dye: no scenarios match ${paths.join(' ')}`)
    io.setExitCode(2)
    return
  }
  let flows: Map<string, Flow> | undefined
  const problems: Problem[] = []
  let invalid = 0
  for (const file of files) {
    const loaded = await loadScenarioFile(file)
    const found = [...loaded.problems]
    if (loaded.scenario?.flow) {
      flows ??= config?.config.flows
        ? await loadFlowRegistry(config.config.flows, config.root)
        : new Map()
      found.push(...checkFlowNames(loaded.scenario, flows))
    }
    if (found.length > 0) invalid++
    problems.push(...found)
  }
  if (problems.length > 0) io.out(formatProblems(problems))
  const noun = (n: number) => `${n} scenario${n === 1 ? '' : 's'}`
  if (files.length === 0) {
    io.out('No scenarios found (looked for *.dye.yaml).')
  } else if (invalid === 0) {
    io.out(`${noun(files.length)} valid.`)
  } else {
    io.out(`${noun(invalid)} of ${files.length} with problems.`)
    io.setExitCode(2)
  }
}

/** The config, if there is one: validate works without it, using the default scenario glob. */
async function optionalConfig(
  globals: GlobalOptions,
  cwd: string,
): Promise<LoadedConfig | undefined> {
  // An explicit config must exist; otherwise a missing one just means the defaults.
  if (!globals.config && !process.env.DYE_CONFIG) {
    try {
      findConfigFile({ cwd, env: {} })
    } catch {
      return undefined
    }
  }
  return loadConfig({ cwd, ...(globals.config ? { file: globals.config } : {}) })
}
