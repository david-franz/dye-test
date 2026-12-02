import { Command } from 'commander'
import { awsConnector } from '../aws/connect'
import { awsReplayer } from '../aws/replay'
import { TAP_ADAPTERS, tapAdapterFor } from '../aws/taps'
import type { EnvironmentConnector } from '../core/ports'
import { SessionCache } from '../core/session'
import type { SweepDeps } from '../core/sweep'
import { version } from '../version'
import { type DoctorOptions, doctorCommand } from './commands/doctor'
import { type GlobalOptions, showEnvironment, useEnvironment } from './commands/env'
import { type InitOptions, initCommand } from './commands/init'
import { login, type Spawn } from './commands/login'
import { INTERRUPTED, type RunCommandOptions, runCommand } from './commands/run'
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

/**
 * Ctrl-C for `dye run` (spec §11.1): the first SIGINT or SIGTERM aborts the running scenarios,
 * which still clean up; a second one exits at once.
 */
function cleanupSignal(io: CliIo): { signal: AbortSignal; done: () => void } {
  const controller = new AbortController()
  const stop = () => {
    if (controller.signal.aborted) process.exit(INTERRUPTED)
    io.err('dye: interrupted; cleaning up (press Ctrl-C again to exit now)')
    controller.abort()
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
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

  const collect = (value: string, previous: string[] = []) => [...previous, value]
  program
    .command('run [paths...]')
    .description("run YAML scenarios (default: the config's scenarios)")
    .option('--var <key=value>', 'override a var; repeatable', collect)
    .option('--tag <tag>', 'only scenarios with this tag; repeatable', collect)
    .option('--grep <text>', 'only scenarios whose name contains this')
    .option('--concurrency <n>', 'scenarios at a time', '4')
    .option('--reporter <name>', 'console, json or junit; repeatable', collect)
    .option('--out <dir>', 'where reports go (default .dye/runs)')
    .option('--bail', 'stop starting scenarios after the first failure')
    .option('--trace <when>', 'print traces always or only for failures')
    .option('--skip-ready', 'skip the readiness checks')
    .action(
      guarded(io, async (paths: string[], options: RunCommandOptions, command: Command) => {
        const interrupt = deps.signal ? undefined : cleanupSignal(io)
        try {
          await runCommand(paths, options, sessions, io, globals(command), {
            sweep: sweepDeps,
            signal: deps.signal ?? (interrupt as { signal: AbortSignal }).signal,
          })
        } finally {
          interrupt?.done()
        }
      }),
    )

  program
    .command('init')
    .description('set up dye-test in this project')
    .option('-y, --yes', 'take every default; never overwrite a file')
    .option('--ci <provider>', 'also write a CI template: github or gitlab')
    .action(
      guarded(io, async (options: InitOptions) => {
        await initCommand(options, io)
      }),
    )

  program
    .command('doctor [paths...]')
    .description('check that an environment is ready to test against')
    .option('--probe-taps', 'also create and delete a tap queue, to check tap permissions')
    .action(
      guarded(io, async (paths: string[], options: DoctorOptions, command: Command) => {
        await doctorCommand(paths, options, sessions, io, globals(command))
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
    .description('print messages from an SNS topic, Kinesis stream or log group as they arrive')
    .option('--match <json>', 'only messages matching this subset pattern')
    .option('--correlate <path>', 'only messages with a value at this path')
    .option('--equals <value>', 'with --correlate: only this value')
    .option('--grep <text>', 'only messages whose payload contains this text')
    .option('--paths', 'print every leaf path with its value')
    .option('--count <n>', 'exit after n messages')
    .option('--format <format>', 'pretty or json', 'pretty')
    .option('--since <duration>', 'Kinesis and log groups: start this far back')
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
