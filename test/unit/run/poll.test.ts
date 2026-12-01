import { describe, expect, it } from 'vitest'
import { PollTimeout, poll } from '../../../src/core/run/poll'
import { FakeClock } from '../../helpers/fake-clock'

const backoff = { initialMs: 500, factor: 1.5, maxMs: 5_000 }

/** An attempt that fails `failures` times, then returns 'ok'. Records when each try started. */
function flaky(clock: FakeClock, failures: number, durationMs = 0) {
  const starts: number[] = []
  const t0 = clock.now()
  const attempt = async (n: number) => {
    starts.push(clock.now() - t0)
    if (durationMs) await clock.sleep(durationMs)
    if (n <= failures) throw new Error(`not yet (${n})`)
    return 'ok'
  }
  return { attempt, starts }
}

describe('poll', () => {
  it('waits a fixed interval when one is set', async () => {
    const clock = new FakeClock()
    const { attempt, starts } = flaky(clock, 3)
    const result = await clock.drive(
      poll(attempt, { withinMs: 30_000, intervalMs: 1_000, backoff, clock }),
    )
    expect(result.value).toBe('ok')
    expect(result.attempts).toBe(4)
    expect(starts).toEqual([0, 1_000, 2_000, 3_000])
  })

  it('backs off when no interval is set, up to the maximum', async () => {
    const clock = new FakeClock()
    const { attempt, starts } = flaky(clock, 8)
    await clock.drive(poll(attempt, { withinMs: 60_000, backoff, clock }))
    const gaps = starts.slice(1).map((s, i) => s - (starts[i] ?? 0))
    expect(gaps).toEqual([500, 750, 1_125, 1_688, 2_532, 3_798, 5_000, 5_000])
  })

  it('waits from the end of one attempt to the start of the next', async () => {
    const clock = new FakeClock()
    const { attempt, starts } = flaky(clock, 2, 300)
    await clock.drive(poll(attempt, { withinMs: 30_000, intervalMs: 1_000, backoff, clock }))
    expect(starts).toEqual([0, 1_300, 2_600])
  })

  it('makes a last attempt at the deadline, then gives up with the last error', async () => {
    const clock = new FakeClock()
    const { attempt, starts } = flaky(clock, 99)
    const error = await clock
      .drive(poll(attempt, { withinMs: 2_500, intervalMs: 1_000, backoff, clock }))
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(PollTimeout)
    expect(starts).toEqual([0, 1_000, 2_000, 2_500])
    expect((error as PollTimeout).attempts).toBe(4)
    expect((error as PollTimeout).lastError).toEqual(new Error('not yet (4)'))
    expect((error as PollTimeout).stillRunning).toBe(false)
  })

  it('times out an attempt that is still running at the deadline', async () => {
    const clock = new FakeClock()
    const { attempt } = flaky(clock, 0, 10_000)
    const error = await clock
      .drive(poll(attempt, { withinMs: 1_000, intervalMs: 100, backoff, clock }))
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(PollTimeout)
    expect((error as PollTimeout).stillRunning).toBe(true)
    expect(clock.now() - Date.UTC(2026, 11, 1)).toBe(1_000)
  })

  it('reports how precisely the passing time is known', async () => {
    const clock = new FakeClock()
    const first = await clock.drive(
      poll(flaky(clock, 0).attempt, { withinMs: 5_000, backoff, clock }),
    )
    expect(first.precisionMs).toBe(0)
    const later = await clock.drive(
      poll(flaky(clock, 2).attempt, { withinMs: 5_000, intervalMs: 400, backoff, clock }),
    )
    expect(later.precisionMs).toBe(400)
  })

  it('stops when the signal aborts', async () => {
    const clock = new FakeClock()
    const controller = new AbortController()
    const reason = new Error('run aborted')
    const { attempt } = flaky(clock, 99)
    const running = poll(attempt, {
      withinMs: 60_000,
      intervalMs: 1_000,
      backoff,
      clock,
      signal: controller.signal,
    })
    await clock.advance(2_500)
    controller.abort(reason)
    await expect(running).rejects.toBe(reason)
  })

  it('accepts synchronous attempts', async () => {
    const clock = new FakeClock()
    const result = await clock.drive(poll(() => 42, { withinMs: 1_000, backoff, clock }))
    expect(result).toMatchObject({ value: 42, attempts: 1 })
  })
})
