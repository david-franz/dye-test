// `import { yamlSuite } from 'dye-test/vitest'` (spec §7.11).

import { relative, resolve } from 'node:path'
import { describe, test } from 'vitest'
import { awsConnector } from '../../aws/connect'
import { loadConfig } from '../../core/config/load'
import { DEFAULTS } from '../../core/defaults'
import { DyeConfigError } from '../../core/errors'
import { ensureReady } from '../../core/ready'
import { SessionCache } from '../../core/session'
import { parseDuration } from '../../core/time/duration'
import { runScenario } from '../../yaml/interpret'
import { formatProblems, type LoadedScenario, loadScenarioFile } from '../../yaml/load'
import { findScenarioFiles, selectScenarios } from '../../yaml/scenarios'

export interface YamlSuiteOptions {
  /** Only scenarios with every one of these tags. */
  tags?: string[]
  /** Only scenarios whose name contains this. */
  grep?: string
  /** Override vars, as `dye run --var` does. */
  vars?: Record<string, unknown>
}

const sessions = new SessionCache(awsConnector)

/** Room for Vitest's own work around a scenario, on top of its run and cleanup timeouts. */
const MARGIN_MS = 30_000

/**
 * Registers each YAML scenario as a Vitest test, grouped by file, so YAML and TypeScript tests
 * share one invocation, one broker and one report (spec §7.11). Discovery reads the disk, so await
 * it at the top level of a test file:
 *
 * ```ts
 * import { yamlSuite } from 'dye-test/vitest'
 * await yamlSuite('e2e/**\/*.dye.yaml')
 * ```
 *
 * With no globs, the config's `scenarios` are used. A file that isn't valid becomes a failing test
 * that lists its problems. Each test's timeout is its run timeout plus the cleanup budget, so
 * Vitest never abandons a scenario before its cleanup is done.
 */
export async function yamlSuite(
  globs?: string | readonly string[],
  options: YamlSuiteOptions = {},
): Promise<void> {
  const loaded = await loadConfig()
  const { config, root } = loaded
  const patterns = typeof globs === 'string' ? [globs] : (globs ?? [])
  const files = await findScenarioFiles(patterns, {
    cwd: patterns.length > 0 ? process.cwd() : root,
    patterns: config.scenarios,
  })
  if (files.length === 0) {
    throw new DyeConfigError(
      `yamlSuite found no scenarios${patterns.length > 0 ? ` matching ${patterns.join(', ')}` : ''}.`,
    )
  }
  const cleanupMs =
    config.defaults?.cleanupTimeout !== undefined
      ? parseDuration(config.defaults.cleanupTimeout, 'defaults.cleanupTimeout')
      : DEFAULTS.cleanupTotalTimeoutMs
  const timeoutFor = (scenario: LoadedScenario) =>
    parseDuration(
      scenario.timeout ?? config.defaults?.timeout ?? DEFAULTS.runTimeoutMs,
      'timeout',
    ) +
    cleanupMs +
    MARGIN_MS
  const reportDir = config.report?.dir ? resolve(root, config.report.dir) : undefined

  for (const file of files) {
    const shown = relative(root, file) || file
    const result = await loadScenarioFile(file)
    const scenario = result.scenario
    if (!scenario || result.problems.length > 0) {
      test(shown, () => {
        throw new DyeConfigError(
          `${shown} isn't a valid scenario:\n${formatProblems(result.problems)}`,
        )
      })
      continue
    }
    const [selected] = selectScenarios([scenario], {
      tags: options.tags ?? [],
      ...(options.grep !== undefined ? { grep: options.grep } : {}),
    })
    if (!selected) continue
    describe(shown, () => {
      test(
        selected.name,
        async (context) => {
          const session = await sessions.get()
          await ensureReady(session)
          const outcome = await runScenario(session, selected, {
            vars: options.vars ?? {},
            env: process.env,
            ...(reportDir ? { reportDir } : {}),
          })
          if (outcome.status === 'skipped') context.skip(outcome.reason)
          else if (outcome.status === 'failed') throw outcome.error
        },
        timeoutFor(selected),
      )
    })
  }
}
