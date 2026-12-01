import { Command } from 'commander'
import { version } from '../version'

/** Builds the `dye` command. Commands are added per milestone (spec §13). */
export function createProgram(): Command {
  const program = new Command()
    .name('dye')
    .description('End-to-end tests for event-driven systems on AWS.')
    .version(version)
    .showHelpAfterError()

  program.action(() => {
    program.outputHelp()
  })

  return program
}
