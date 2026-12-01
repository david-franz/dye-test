import { Command } from 'commander'
import { awsConnector } from '../aws/connect'
import { awsReplayer } from '../aws/replay'
import { TAP_ADAPTERS, tapAdapterFor } from '../aws/taps'
import type { EnvironmentConnector } from '../core/ports'
import { SessionCache } from '../core/session'
import type { SweepDeps } from '../core/sweep'
import { version } from '../version'
import { type GlobalOptions, showEnvironment, useEnvironment } from './commands/env'
import { login, type Spawn } from './commands/login'
import { type SweepCommandOptions, sweepCommand } from './commands/sweep'
import { type TailOptions, tail } from './commands/tail'
import { validate } from './commands/validate'
import { type CliIo, guarded, processIo } from './io'

export interface ProgramDeps {
  connector?: EnvironmentConnector
  io?: CliIo
  spawn?: Spawn
  /** Stops long-running commands (`tail`). Default: SIGINT or SIGTERM. */
  signal?: AbortSignal
  sweep?: SweepDeps
}

/** An abort signal for Ctrl-C, released when the command ends. */
function interruptSignal(): { signal: AbortSignal; done: () => void } {
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  return {
    signal: controller.signal,
    done: () => {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
    },
  }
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

  const sweepDeps: SweepDeps = deps.sweep ?? {
    tapAdapters: Object.values(TAP_ADAPTERS),
    replayer: awsReplayer,
  }

  program
    .command('sweep')
    .description('remove stale taps and replay cleanups from runs that died')
    .option('--dry-run', 'list what would be removed, without removing it')
    .option('--older-than <duration>', 'only what has been idle at least this long')
    .option('--all-owners', "include other owners' resources (needs --older-than)")
    .option('--taps-only', 'only taps, subscriptions and locks')
    .option('--ledger-only', 'only ledgers of dead runs')
    .action(
      guarded(io, async (options: SweepCommandOptions, command: Command) => {
        await sweepCommand(options, sessions, io, globals(command), sweepDeps)
      }),
    )

  program
    .command('validate [paths...]')
    .description('check scenarios against the format, without calling AWS')
    .action(
      guarded(io, async (paths: string[], _options: unknown, command: Command) => {
        await validate(paths, io, globals(command))
      }),
    )

  program
    .command('tail <target>')
    .description('print messages from an SNS topic or Kinesis stream as they arrive')
    .option('--match <json>', 'only messages matching this subset pattern')
    .option('--correlate <path>', 'only messages with a value at this path')
    .option('--equals <value>', 'with --correlate: only this value')
    .option('--grep <text>', 'only messages whose payload contains this text')
    .option('--paths', 'print every leaf path with its value')
    .option('--count <n>', 'exit after n messages')
    .option('--format <format>', 'pretty or json', 'pretty')
    .option('--since <duration>', 'Kinesis: start this far back')
    .option('--partition-key <key>', "Kinesis: read only this key's shard")
    .action(
      guarded(io, async (target: string, options: TailOptions, command: Command) => {
        const interrupt = deps.signal ? undefined : interruptSignal()
        try {
          await tail(target, options, {
            sessions,
            io,
            globals: globals(command),
            sweep: sweepDeps,
            tapAdapterFor,
            signal: deps.signal ?? (interrupt as { signal: AbortSignal }).signal,
          })
        } finally {
          interrupt?.done()
        }
      }),
    )

  return program
}
