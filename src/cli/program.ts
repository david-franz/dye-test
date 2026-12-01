import { Command } from 'commander'
import { awsConnector } from '../aws/connect'
import type { EnvironmentConnector } from '../core/ports'
import { SessionCache } from '../core/session'
import { version } from '../version'
import { type GlobalOptions, showEnvironment, useEnvironment } from './commands/env'
import { login, type Spawn } from './commands/login'
import { type CliIo, guarded, processIo } from './io'

export interface ProgramDeps {
  connector?: EnvironmentConnector
  io?: CliIo
  spawn?: Spawn
}

/** Builds the `dye` command. Commands are added per milestone (spec §13). */
export function createProgram(deps: ProgramDeps = {}): Command {
  const connector = deps.connector ?? awsConnector
  const io = deps.io ?? processIo
  const sessions = new SessionCache(connector)
  const globals = (command: Command) => command.optsWithGlobals<GlobalOptions>()

  const program = new Command()
    .name('dye')
    .description('End-to-end tests for event-driven systems on AWS.')
    .version(version)
    .option('--env <name>', 'environment to use')
    .option('--profile <name>', 'AWS profile to use')
    .option('--config <path>', 'path to dye.config.ts')
    .showHelpAfterError()

  const env = program
    .command('env')
    .description('show the environment, AWS profile and identity (runs the account guard)')
    .action(
      guarded(io, async (_options: unknown, command: Command) => {
        await showEnvironment(sessions, io, globals(command))
      }),
    )
  env
    .command('use <name>')
    .description('set the default environment for this project')
    .action(
      guarded(io, async (name: string, _options: unknown, command: Command) => {
        await useEnvironment(name, io, globals(command))
      }),
    )

  program
    .command('login [env]')
    .description("sign in with aws sso login for an environment's AWS profile")
    .action(
      guarded(io, async (name: string | undefined, _options: unknown, command: Command) => {
        await login(name, connector, io, globals(command), deps.spawn)
      }),
    )

  return program
}
