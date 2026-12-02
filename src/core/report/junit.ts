/** One scenario's result, as JUnit sees it (spec §14). */
export interface JunitCase {
  name: string
  /** The scenario file, as the case's class name, so CI groups cases by file. */
  file: string
  status: 'passed' | 'failed' | 'skipped'
  durationMs: number
  /** The "stuck between" line, or the error's first line. */
  failure?: { message: string; type: string; detail: string }
  skipped?: string
  /** The plain trace. */
  output?: string
}

/**
 * JUnit XML for `dye run --reporter junit`: one test case per scenario. The failure message is
 * the "stuck between" summary, and the trace goes in system-out (spec §14).
 */
export function junitXml(
  cases: readonly JunitCase[],
  options: { suite: string; timestamp: Date; durationMs: number },
): string {
  const failures = cases.filter((c) => c.status === 'failed').length
  const skipped = cases.filter((c) => c.status === 'skipped').length
  const counts = `tests="${cases.length}" failures="${failures}" errors="0" skipped="${skipped}" time="${seconds(options.durationMs)}"`
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="dye-test" ${counts}>`,
    `  <testsuite name="${attr(options.suite)}" ${counts} timestamp="${options.timestamp.toISOString()}">`,
  ]
  for (const c of cases) {
    const open = `    <testcase name="${attr(c.name)}" classname="${attr(c.file)}" time="${seconds(c.durationMs)}"`
    const body: string[] = []
    if (c.status === 'failed' && c.failure) {
      body.push(
        `      <failure message="${attr(c.failure.message)}" type="${attr(c.failure.type)}">${text(c.failure.detail)}</failure>`,
      )
    }
    if (c.status === 'skipped') body.push(`      <skipped message="${attr(c.skipped ?? '')}"/>`)
    if (c.output) body.push(`      <system-out>${text(c.output)}</system-out>`)
    if (body.length === 0) lines.push(`${open}/>`)
    else lines.push(`${open}>`, ...body, '    </testcase>')
  }
  lines.push('  </testsuite>', '</testsuites>', '')
  return lines.join('\n')
}

function seconds(ms: number): string {
  return (ms / 1000).toFixed(3)
}

/** XML 1.0 can't hold most control characters at all, escaped or not; ANSI colours go too. */
function clean(value: string): string {
  return (
    value
      // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point.
      .replace(/\u001b\[[0-9;]*m/g, '')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point.
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, '')
  )
}

function text(value: string): string {
  return clean(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function attr(value: string): string {
  return text(value).replace(/"/g, '&quot;').replace(/'/g, '&apos;').replace(/\n/g, '&#10;')
}
