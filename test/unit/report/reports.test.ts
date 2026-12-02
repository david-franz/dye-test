import { describe, expect, it } from 'vitest'
import { reportJson } from '../../../src/core/report/json'
import { junitXml } from '../../../src/core/report/junit'
import type { RunReport } from '../../../src/core/run/run'

const report: RunReport = {
  runId: 'tester-01abc',
  name: 'order',
  short: '01abc',
  environment: 'dev',
  status: 'passed',
  startedAt: Date.UTC(2026, 11, 1),
  durationMs: 1234,
  entries: [],
  cleanup: [],
  warnings: ['latency a → b was 2s, over 1s'],
  observations: [
    {
      checkpoint: 'heard',
      kind: 'matched',
      at: { ms: 1, clock: 'aws', precisionMs: 1, source: 'sns Timestamp' },
      body: { secret: 'card 4111' },
      attributes: { token: 'x' },
      meta: { messageId: 'm1' },
    },
  ],
  exchanges: [
    {
      method: 'POST',
      url: 'https://api/x',
      status: 201,
      durationMs: 5,
      requestBody: '{"card":"4111"}',
      responseBody: '{"id":1}',
      at: 1,
    },
  ],
}

describe('JSON reports', () => {
  it('keep payloads by default, with the scenario and account', () => {
    const json = reportJson(report, {
      scenario: { name: 'order', file: 'e2e/o.dye.yaml' },
      account: '111111111111',
    })
    expect(json).toMatchObject({
      version: 1,
      runId: 'tester-01abc',
      scenario: { file: 'e2e/o.dye.yaml' },
      account: '111111111111',
      startedAt: '2026-12-01T00:00:00.000Z',
      warnings: ['latency a → b was 2s, over 1s'],
      observations: [{ body: { secret: 'card 4111' }, attributes: { token: 'x' } }],
      exchanges: [{ requestBody: '{"card":"4111"}' }],
    })
  })

  it("drop payloads with report.payloads: 'none', keeping the metadata", () => {
    const text = JSON.stringify(reportJson(report, { payloads: 'none' }))
    expect(text).not.toContain('4111')
    expect(text).not.toContain('token')
    expect(reportJson(report, { payloads: 'none' })).toMatchObject({
      observations: [{ checkpoint: 'heard', kind: 'matched', meta: { messageId: 'm1' } }],
      exchanges: [{ method: 'POST', status: 201 }],
    })
  })
})

describe('JUnit XML', () => {
  it('has one case per scenario, with failures, skips and escaped text', () => {
    const xml = junitXml(
      [
        {
          name: 'passes',
          file: 'e2e/a.dye.yaml',
          status: 'passed',
          durationMs: 1500,
          output: '✓ passes',
        },
        {
          name: 'fails <badly> & "loudly"',
          file: 'e2e/b.dye.yaml',
          status: 'failed',
          durationMs: 2000,
          failure: {
            message: 'stuck between a and b',
            type: 'DyeTimeoutError',
            detail: 'x < y\n\u001b[31mred\u001b[39m\u0007',
          },
          output: 'trace',
        },
        {
          name: 'skips',
          file: 'e2e/c.dye.yaml',
          status: 'skipped',
          durationMs: 0,
          skipped: "only for dev's env",
        },
      ],
      { suite: 'dye run (dev)', timestamp: new Date(Date.UTC(2026, 11, 1)), durationMs: 3500 },
    )
    expect(xml).toContain(
      '<testsuites name="dye-test" tests="3" failures="1" errors="0" skipped="1" time="3.500">',
    )
    expect(xml).toContain('<testcase name="passes" classname="e2e/a.dye.yaml" time="1.500">')
    expect(xml).toContain(
      '<testcase name="fails &lt;badly&gt; &amp; &quot;loudly&quot;" classname="e2e/b.dye.yaml" time="2.000">',
    )
    expect(xml).toContain(
      '<failure message="stuck between a and b" type="DyeTimeoutError">x &lt; y\nred</failure>',
    )
    expect(xml).toContain('<skipped message="only for dev&apos;s env"/>')
    expect(xml).toContain('timestamp="2026-12-01T00:00:00.000Z"')
  })
})
