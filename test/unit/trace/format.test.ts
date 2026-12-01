import { describe, expect, it } from 'vitest'
import { formatRun, type RunSummary } from '../../../src/core/trace/format'
import { Trace } from '../../../src/core/trace/trace'
import { FakeClock } from '../../helpers/fake-clock'

function scenario() {
  const clock = new FakeClock()
  const t0 = clock.now()
  const trace = new Trace(clock)
  const local = (offset: number, precisionMs = 0) => ({
    ms: t0 + offset,
    clock: 'local' as const,
    precisionMs,
    source: 'test',
  })

  const send = trace.begin('put', 'send', 'put kinesis orders-in-dev')
  trace.succeed(send, local(0))
  const stored = trace.begin('reach', 'stored', 'dynamodb orders-dev')
  trace.succeed(stored, local(410, 250))
  const reserved = trace.begin('reach', 'reserved', 'sns inventory-events-dev', { after: 'stored' })
  trace.succeed(reserved, { ms: t0 + 2_100, clock: 'aws', precisionMs: 1, source: 'sns.Timestamp' })
  return { trace, t0, local }
}

const summary = (overrides: Partial<RunSummary>): RunSummary => ({
  name: 'order reserves stock',
  short: '8f2k1q',
  environment: 'dev',
  status: 'passed',
  startedAt: Date.UTC(2026, 11, 1),
  durationMs: 9_800,
  entries: [],
  cleanup: [],
  ...overrides,
})

describe('formatRun', () => {
  it('shows a passing run with times, precision and declared deltas', () => {
    const { trace, local } = scenario()
    const stock = trace.begin('eventually', 'stock', 'GET /skus/1')
    stock.detail.attempts = 3
    trace.succeed(stock, local(8_900, 1_000))

    const text = formatRun(
      summary({
        entries: trace.entries,
        cleanup: [{ label: 'sku deleted', status: 'ok', durationMs: 40 }],
      }),
    )
    expect(text).toMatchInlineSnapshot(`
      "✓ order reserves stock   run=8f2k1q  env=dev  9.8s

        send      put kinesis orders-in-dev  +0ms
        stored    dynamodb orders-dev        +410ms   ±250ms
        reserved  sns inventory-events-dev   ~+2.1s   Δ~1.7s from stored
        stock     GET /skus/1 (3 tries)      +8.9s    ±1s
        cleanup   sku deleted"
    `)
  })

  it('says where a failing run got stuck, with the failure detail', () => {
    const { trace } = scenario()
    const shipped = trace.begin('reach', 'shipped', 'sns fulfilment-events-dev')
    trace.fail(
      shipped,
      'not reached within 30s\ntap live 3h12m · 214 messages seen · 0 matched',
      'timeout',
    )
    const text = formatRun(
      summary({
        status: 'failed',
        durationMs: 31_400,
        entries: trace.entries,
        cleanup: [{ label: 'sku', status: 'failed', durationMs: 5, error: '404 Not Found' }],
      }),
    )
    expect(text).toContain('✗ order reserves stock   run=8f2k1q  env=dev  failed after 31.4s')
    expect(text).toContain('  stuck between reserved and shipped')
    expect(text).toContain('shipped   sns fulfilment-events-dev  not reached within 30s')
    expect(text).toContain('\n            tap live 3h12m · 214 messages seen · 0 matched\n')
    expect(text).toContain('cleanup   sku failed: 404 Not Found')
  })

  it('says stuck at the first entry when nothing was reached', () => {
    const trace = new Trace(new FakeClock())
    trace.fail(
      trace.begin('reach', 'stored', 'dynamodb orders'),
      'not reached within 10s',
      'timeout',
    )
    const text = formatRun(summary({ status: 'failed', entries: trace.entries }))
    expect(text).toContain('stuck at stored')
  })

  it('warns that LocalStack timings are not meaningful', () => {
    expect(formatRun(summary({ localstack: true }))).toContain(
      'LocalStack: timings don’t reflect AWS',
    )
  })

  it('shows times before the first entry with a minus sign', () => {
    const { trace, local } = scenario()
    trace.succeed(trace.begin('reach', 'early', 's3 receipts'), local(-300))
    const text = formatRun(summary({ entries: trace.entries }))
    expect(text).toContain('early     s3 receipts                -300ms')
    expect(text).not.toContain('+-')
  })

  it('only colours when asked', () => {
    const plain = formatRun(summary({}))
    const coloured = formatRun(summary({}), { color: true })
    expect(plain).not.toContain('\u001b[')
    expect(coloured).toContain('\u001b[')
  })
})

describe('Trace', () => {
  it('measures between entries and marks mixed clocks as approximate', () => {
    const { trace } = scenario()
    expect(trace.between('send', 'stored')).toBe(410)
    expect(trace.span('stored', 'reserved')).toEqual({
      ms: 1_690,
      approximate: true,
      precisionMs: 251,
    })
  })

  it('gives repeated ids a suffix', () => {
    const trace = new Trace(new FakeClock())
    trace.begin('step', 'stock', 'a')
    expect(trace.begin('step', 'stock', 'b').id).toBe('stock#2')
  })

  it('explains missing or unreached entries', () => {
    const { trace } = scenario()
    expect(() => trace.between('send', 'nope')).toThrow(
      'The trace has no entry "nope". Entries: send, stored, reserved.',
    )
    trace.begin('reach', 'pending', 'x')
    expect(() => trace.between('send', 'pending')).toThrow('"pending" was never reached')
  })
})
