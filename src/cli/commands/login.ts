import { spawn as nodeSpawn, type SpawnOptions } from 'node:child_process'
import {
  explicitProfile,
  resolveEnvironment,
  selectEnvironment,
} from '../../core/config/environment'
import { loadConfig } from '../../core/config/load'
import { readLocalOverrides, readLocalState } from '../../core/config/local'
import { DyeConfigError } from '../../core/errors'
import { createLogger } from '../../core/log'
import type { EnvironmentConnector } from '../../core/ports'
import type { CliIo } from '../io'
import type { GlobalOptions } from './env'

export type Spawn = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => Pick<ReturnType<typeof nodeSpawn>, 'on'>

const INSTALL_URL = 'https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html'

/** `dye login [env]`: runs `aws sso login` for the environment's profile (spec §5.2). */
export async function login(
  envArgument: string | undefined,
  connector: EnvironmentConnector,
  io: CliIo,
  options: GlobalOptions,
  spawn: Spawn = nodeSpawn,
): Promise<void> {
  const loaded = await loadConfig(options.config ? { file: options.config } : {})
  const requested = envArgument ?? options.env
  const selection = selectEnvironment(loaded.config, {
    ...(requested ? { explicit: { name: requested, source: '--env' } } : {}),
    state: await readLocalState(loaded.root),
  })
  const environment = resolveEnvironment(loaded.config, selection.name)
  if (environment.kind !== 'aws') {
    io.out(
      `Environment "${environment.name}" uses ${environment.kind === 'localstack' ? 'LocalStack' : 'an emulator'}, so there's nothing to sign in to.`,
    )
    return
  }
  const profile = explicitProfile({
    ...(options.profile ? { flag: options.profile } : {}),
    local: await readLocalOverrides(loaded.root),
    ...(environment.accountId ? { accountId: environment.accountId } : {}),
  })
  const chosen = await connector.loginProfile(environment, {
    ...(profile ? { profile } : {}),
    log: createLogger(),
  })
  if (!chosen.sso) {
    io.out(
      `Profile "${chosen.profile}" doesn't use IAM Identity Center (SSO), so there's nothing to sign in to.`,
    )
    return
  }

  io.out(`Signing in to environment "${environment.name}" with ${chosen.via}…`)
  const code = await new Promise<number>((resolve, reject) => {
    const child = spawn('aws', ['sso', 'login', '--profile', chosen.profile], { stdio: 'inherit' })
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        reject(
          new DyeConfigError('"dye login" needs AWS CLI v2, and "aws" isn\'t on your PATH.', {
            hint: `Install it: ${INSTALL_URL}`,
          }),
        )
      } else {
        reject(error)
      }
    })
    child.on('exit', (exitCode: number | null) => resolve(exitCode ?? 1))
  })
  if (code !== 0) io.setExitCode(code)
}
