import { describe, expect, it } from 'vitest'
import {
  appendToMessage,
  DyeAuthError,
  DyeError,
  DyeTimeoutError,
  errorSummary,
} from '../../src/core/errors'

describe('DyeError', () => {
  it('carries a code, a hint on its own line, and a cause', () => {
    const cause = new Error('token expired')
    const error = new DyeAuthError('AWS SSO session for profile "dev" has expired.', {
      hint: 'Run: npx dye login dev',
      cause,
    })
    expect(error).toBeInstanceOf(DyeError)
    expect(error.name).toBe('DyeAuthError')
    expect(error.code).toBe('auth')
    expect(error.hint).toBe('Run: npx dye login dev')
    expect(error.message).toBe(
      'AWS SSO session for profile "dev" has expired.\nRun: npx dye login dev',
    )
    expect(error.cause).toBe(cause)
  })
})

describe('appendToMessage', () => {
  it('keeps the same error, class and properties', () => {
    const original = Object.assign(new DyeTimeoutError('too slow'), { actual: 1, expected: 2 })
    const result = appendToMessage(original, 'TRACE')
    expect(result).toBe(original)
    expect(result).toBeInstanceOf(DyeTimeoutError)
    expect(result.message).toBe('too slow\n\nTRACE')
    expect(result).toMatchObject({ actual: 1, expected: 2 })
  })

  it('updates the stack header so runners print the new message once', () => {
    const error = new Error('boom')
    appendToMessage(error, 'TRACE')
    expect(error.stack?.startsWith('Error: boom\n\nTRACE\n')).toBe(true)
    expect(error.stack?.match(/TRACE/g)).toHaveLength(1)
  })

  it('wraps things that are not errors', () => {
    const result = appendToMessage('just a string', 'TRACE')
    expect(result).toBeInstanceOf(Error)
    expect(result.message).toBe('just a string\n\nTRACE')
  })
})

describe('errorSummary', () => {
  it('takes the first lines of a message', () => {
    expect(errorSummary(new Error('one\ntwo\nthree'), 2)).toBe('one\ntwo')
    expect(errorSummary('plain')).toBe('plain')
  })
})
