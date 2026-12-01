import { loadConfig } from '../../core/config/load'
import { writeLocalState } from '../../core/config/local'
import { DyeConfigError } from '../../core/errors'
import { formatBanner, type SessionCache, type SessionRequest } from '../../core/session'
import type { CliIo } from '../io'

export interface GlobalOptions {
  env?: string
  profile?: string
  config?: string
}

/** The session the global flags ask for. */
export function sessionRequest(options: GlobalOptions): SessionRequest {
  return {
    ...(options.env ? { env: { name: options.env, source: '--env' as const } } : {}),
    ...(options.profile ? { profile: options.profile } : {}),
    ...(options.config ? { configFile: options.config } : {}),
  }
}

/** `dye env`: connect, run the guard, and print the banner (spec §13). */
export async function showEnvironment(sessions: SessionCache, io: CliIo, options: GlobalOptions) {
  const session = await sessions.get(sessionRequest(options))
  io.out(formatBanner(session))
}

/** `dye env use <name>`: remember the default environment in `.dye/state.json`. */
export async function useEnvironment(name: string, io: CliIo, options: GlobalOptions) {
  const loaded = await loadConfig(options.config ? { file: options.config } : {})
  const names = Object.keys(loaded.config.environments)
  if (!names.includes(name)) {
    throw new DyeConfigError(
      `Environment "${name}" isn't in the config. Environments: ${names.join(', ')}.`,
    )
  }
  await writeLocalState(loaded.root, { environment: name })
  io.out(`Default environment is now "${name}" (saved in .dye/state.json).`)
}
