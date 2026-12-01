import type { Clock } from '../../src/core/time/clock'

interface Sleeper {
  until: number
  seq: number
  resolve: () => void
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

/**
 * A clock that only moves when told to. `drive(promise)` runs code that waits on the clock,
 * jumping time forward whenever everything is asleep, so tests never wait for real time.
 *
 * Only drive code whose waiting is on this clock. Real I/O (files, sockets) in flight looks like
 * "everything is asleep", so time jumps ahead while it's pending.
 */
export class FakeClock implements Clock {
  #now: number
  #seq = 0
  readonly #sleepers: Sleeper[] = []

  constructor(start = Date.UTC(2026, 11, 1, 0, 0, 0)) {
    this.#now = start
  }

  now(): number {
    return this.#now
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason)
    return new Promise((resolve, reject) => {
      const sleeper: Sleeper = { until: this.#now + Math.max(0, ms), seq: this.#seq++, resolve }
      this.#sleepers.push(sleeper)
      signal?.addEventListener(
        'abort',
        () => {
          this.#remove(sleeper)
          reject(signal.reason)
        },
        { once: true },
      )
    })
  }

  /** Moves time forward by `ms`, waking every sleeper due on the way, in order. */
  async advance(ms: number): Promise<void> {
    const target = this.#now + ms
    for (;;) {
      await flush()
      const next = this.#earliest()
      if (!next || next.until > target) break
      this.#wake(next)
    }
    this.#now = target
    await flush()
  }

  /** Runs until `promise` settles, jumping to the next sleeper whenever nothing else is happening. */
  async drive<T>(promise: Promise<T>, maxSteps = 10_000): Promise<T> {
    let settled = false
    promise.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )
    for (let step = 0; step < maxSteps && !settled; step++) {
      await flush()
      if (settled) break
      const next = this.#earliest()
      if (next) this.#wake(next)
      else await new Promise((resolve) => setTimeout(resolve, 1)) // waiting on real I/O
    }
    if (!settled) throw new Error(`FakeClock.drive: still unsettled after ${maxSteps} steps`)
    return promise
  }

  #earliest(): Sleeper | undefined {
    return [...this.#sleepers].sort((a, b) => a.until - b.until || a.seq - b.seq)[0]
  }

  #wake(sleeper: Sleeper): void {
    this.#remove(sleeper)
    this.#now = Math.max(this.#now, sleeper.until)
    sleeper.resolve()
  }

  #remove(sleeper: Sleeper): void {
    const index = this.#sleepers.indexOf(sleeper)
    if (index !== -1) this.#sleepers.splice(index, 1)
  }
}
