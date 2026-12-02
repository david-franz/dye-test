// Log lines as observations (spec §9.8): what a line's body is, and the filter pattern that asks
// CloudWatch Logs for only the lines carrying the values runs are waiting for.

/** Parses text that is a JSON object or array; anything else is undefined. */
function json(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    return undefined
  }
}

/** Lambda's text log format: `2026-12-02T00:00:00.000Z\t<request id>\tINFO\t<message>`. */
const LAMBDA_TEXT = /^\d{4}-\d\d-\d\dT[\d:.]+Z\t[^\t]*\t[A-Z]+\t/

/**
 * A log line's body: the JSON it holds (a structured log line, or the message part of Lambda's text
 * format), else its text. Lambda's own prefix (time, request id, level) is dropped, since it never
 * carries the dye.
 */
export function parseLogLine(message: string): unknown {
  const text = message.replace(/\s+$/, '')
  const whole = json(text)
  if (whole !== undefined) return whole
  const prefix = text.match(LAMBDA_TEXT)
  if (prefix) {
    const rest = text.slice(prefix[0].length)
    return json(rest) ?? rest
  }
  return text
}

/** CloudWatch Logs' limit on a filter pattern's length. */
export const PATTERN_MAX = 1024

/**
 * The filter pattern for lines containing any of `values`: `"a"` for one, `?"a" ?"b"` for several.
 * Undefined, meaning every line, when there are none, when one can't be quoted, or when the
 * pattern would be too long. Only an optimisation: the tap host still checks every line.
 */
export function filterPattern(values: readonly string[]): string | undefined {
  if (values.length === 0 || values.some((v) => v === '' || /["\\\n]/.test(v))) return undefined
  const pattern =
    values.length === 1 ? `"${values[0]}"` : values.map((value) => `?"${value}"`).join(' ')
  return pattern.length <= PATTERN_MAX ? pattern : undefined
}
