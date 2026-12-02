export type DyeErrorCode =
  | 'config'
  | 'auth'
  | 'guard'
  | 'not-ready'
  | 'timeout'
  | 'assertion'
  | 'tap'
  | 'http'
  | 'cleanup'
  | 'interrupted'

export interface DyeErrorOptions {
  /** What to do about it, shown on its own line after the message. */
  hint?: string
  cause?: unknown
}

/** Base class for every error dye-test throws (spec §7.10). */
export class DyeError extends Error {
  readonly code: DyeErrorCode
  readonly hint: string | undefined

  constructor(code: DyeErrorCode, message: string, options: DyeErrorOptions = {}) {
    super(options.hint ? `${message}\n${options.hint}` : message, { cause: options.cause })
    this.name = new.target.name
    this.code = code
    this.hint = options.hint
  }
}

export class DyeConfigError extends DyeError {
  constructor(message: string, options?: DyeErrorOptions) {
    super('config', message, options)
  }
}

export class DyeAuthError extends DyeError {
  constructor(message: string, options?: DyeErrorOptions) {
    super('auth', message, options)
  }
}

export class DyeGuardError extends DyeError {
  constructor(message: string, options?: DyeErrorOptions) {
    super('guard', message, options)
  }
}

export class DyeNotReadyError extends DyeError {
  constructor(message: string, options?: DyeErrorOptions) {
    super('not-ready', message, options)
  }
}

export class DyeTimeoutError extends DyeError {
  constructor(message: string, options?: DyeErrorOptions) {
    super('timeout', message, options)
  }
}

export class DyeAssertionError extends DyeError {
  constructor(message: string, options?: DyeErrorOptions) {
    super('assertion', message, options)
  }
}

export class DyeTapError extends DyeError {
  constructor(message: string, options?: DyeErrorOptions) {
    super('tap', message, options)
  }
}

export class DyeHttpError extends DyeError {
  constructor(message: string, options?: DyeErrorOptions) {
    super('http', message, options)
  }
}

export class DyeCleanupError extends DyeError {
  constructor(message: string, options?: DyeErrorOptions) {
    super('cleanup', message, options)
  }
}

/**
 * Appends `text` (usually the run's trace) to an error's message, keeping its class and every
 * other property, so test runners still show their assertion diffs. Non-errors are wrapped.
 */
export function appendToMessage(error: unknown, text: string): Error {
  if (!(error instanceof Error)) return new Error(`${String(error)}\n\n${text}`)
  // Read the stack before changing the message: V8 formats it lazily from the current message.
  const stack = error.stack
  const oldMessage = error.message
  try {
    error.message = `${oldMessage}\n\n${text}`
    const head = `${error.name}: ${oldMessage}`
    if (typeof stack === 'string' && stack.startsWith(head)) {
      error.stack = `${error.name}: ${error.message}${stack.slice(head.length)}`
    }
  } catch {
    // A frozen or exotic error: leave it as it is rather than lose it.
  }
  return error
}

/**
 * Puts `text` in front of an error's message, keeping its class and properties, as
 * {@link appendToMessage} does. YAML uses it to say which step failed.
 */
export function prefixMessage(error: unknown, text: string): Error {
  if (!(error instanceof Error)) return new Error(`${text}${String(error)}`)
  const stack = error.stack
  const oldMessage = error.message
  try {
    error.message = `${text}${oldMessage}`
    const head = `${error.name}: ${oldMessage}`
    if (typeof stack === 'string' && stack.startsWith(head)) {
      error.stack = `${error.name}: ${error.message}${stack.slice(head.length)}`
    }
  } catch {
    // A frozen or exotic error: leave it as it is rather than lose it.
  }
  return error
}

/** The first `maxLines` lines of an error's message, for one-line summaries. */
export function errorSummary(error: unknown, maxLines = 1): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.split('\n').slice(0, maxLines).join('\n')
}
