import { DyeError } from '../core/errors'

export interface CliIo {
  out(text: string): void
  err(text: string): void
  setExitCode(code: number): void
}

export const processIo: CliIo = {
  out: (text) => process.stdout.write(`${text}\n`),
  err: (text) => process.stderr.write(`${text}\n`),
  setExitCode: (code) => {
    process.exitCode = code
  },
}

/** Exit codes (spec §13.6): 2 config/usage, 3 credentials or guard, 4 not ready, 1 anything else. */
export function exitCodeFor(error: unknown): number {
  if (!(error instanceof DyeError)) return 1
  switch (error.code) {
    case 'config':
      return 2
    case 'auth':
    case 'guard':
      return 3
    case 'not-ready':
      return 4
    default:
      return 1
  }
}

/** Wraps a command action: prints dye-test errors plainly and sets the exit code. */
export function guarded<A extends unknown[]>(
  io: CliIo,
  action: (...args: A) => Promise<void>,
): (...args: A) => Promise<void> {
  return async (...args) => {
    try {
      await action(...args)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      io.err(`dye: ${message}`)
      if (!(error instanceof DyeError) && error instanceof Error && error.stack) {
        io.err(error.stack.split('\n').slice(1).join('\n'))
      }
      io.setExitCode(exitCodeFor(error))
    }
  }
}
