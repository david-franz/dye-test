export type LogLevel = 'debug' | 'info' | 'warn' | 'silent'

export interface Logger {
  debug(message: string): void
  info(message: string): void
  warn(message: string): void
}

const ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, silent: 3 }

/** Reads `DYE_LOG` (debug | info | warn | silent). Defaults to warn. */
export function levelFromEnv(env: NodeJS.ProcessEnv = process.env): LogLevel {
  const value = env.DYE_LOG?.toLowerCase()
  return value && value in ORDER ? (value as LogLevel) : 'warn'
}

/** A minimal logger that writes to stderr, so it never mixes with test or CLI output. */
export function createLogger(
  level: LogLevel = levelFromEnv(),
  write: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): Logger {
  const enabled = (at: LogLevel) => ORDER[at] >= ORDER[level]
  return {
    debug: (message) => enabled('debug') && write(`dye: ${message}`),
    info: (message) => enabled('info') && write(`dye: ${message}`),
    warn: (message) => enabled('warn') && write(`dye: warning: ${message}`),
  }
}
