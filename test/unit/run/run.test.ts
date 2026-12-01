import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { DyeTimeoutError } from '../../../src/core/errors'
import { executeRun, type RunInit } from '../../../src/core/run/run'
import { FakeClock } from '../../helpers/fake-clock'
import { type StubServer, startStubServer } from '../../helpers/stub-server'

const init = (overrides: Partial<RunInit> = {}): RunInit => ({
  name: 'order reserves stock',
  owner: 'tester',
  ...overrides,
})

describe('executeRun', () => {
  it('returns the value, the trace and a passing report', async () => {
    const result = await executeRun(init(), async (run) => {
      await run.step('prepare', () => 'done')
      return run.dye
    })
    expect(result.value).toMatch(/^dye-[0-9a-z]{26}$/)
    expect(result.report).toMatchObject({ status: 'passed', name: 'order reserves stock' })
    expect(result.report.runId).toMatch(/^tester-[0-9a-z]{26}$/)
    expect(result.trace.get('prepare')).toMatchObject({ status: 'ok', kind: 'step' })
  })

  it('adds the trace to the message of whatever the test threw, keeping the error', async () => {
    const thrown = new TypeError('boom')
    const error = await executeRun(init(), async (run) => {
      await run.step('prepare', () => {})
      throw thrown
    }).catch((e: unknown) => e)
    expect(error).toBe(thrown)
    expect(thrown.message).toContain('boom\n\n✗ order reserves stock')
    expect(thrown.message).toContain('failed after prepare')
  })

  it('keeps assertion details so test runners can still show a diff', async () => {
    const error = (await executeRun(init(), () => {
      expect(1).toBe(2)
    }).catch((e: unknown) => e)) as Error & { actual?: unknown; expected?: unknown }
    expect(error.name).toBe('AssertionError')
    expect(error.actual).toBe(1)
    expect(error.expected).toBe(2)
    expect(error.message).toContain('✗ order reserves stock')
  })

  it('runs cleanups last-in-first-out, on failure too, and keeps going after one fails', async () => {
    const order: string[] = []
    const error = (await executeRun(init(), (run) => {
      run.onCleanup(() => {
        order.push('first')
      }, 'first')
      run.onCleanup(() => {
        throw new Error('delete failed')
      }, 'second')
      run.onCleanup(() => {
        order.push('third')
      }, 'third')
      throw new Error('test failed')
    }).catch((e: unknown) => e)) as Error
    expect(order).toEqual(['third', 'first'])
    expect(error.message).toContain('cleanup   second failed: delete failed')
  })

  it('times out the whole run and aborts its signal', async () => {
    const clock = new FakeClock()
    let signal: AbortSignal | undefined
    const running = executeRun(init({ clock, timeout: '1s' }), async (run) => {
      signal = run.signal
      await run.sleep('5s')
    })
    const error = await clock.drive(running).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DyeTimeoutError)
    expect((error as Error).message).toMatch(/^The run timed out after 1s\./)
    expect(signal?.aborted).toBe(true)
  })

  it('prints the trace of a passing run only when asked', async () => {
    const print = vi.fn()
    await executeRun(init({ print, printTrace: 'failures' }), () => {})
    expect(print).not.toHaveBeenCalled()
    await executeRun(init({ print, printTrace: 'always' }), () => {})
    expect(print).toHaveBeenCalledOnce()
    expect(print.mock.calls[0]?.[0]).toContain('✓ order reserves stock')
  })
})

describe('dyes', () => {
  it('makes the first declared dye the primary, and uid is idempotent per name', async () => {
    await executeRun(init({ dyes: { order: { format: 'uuid' }, customer: {} } }), (run) => {
      expect(run.dye).toBe(run.dyes.order)
      expect(run.dye).toMatch(/^[0-9a-f-]{36}$/)
      expect(run.dyes.customer).toMatch(/^dye-customer-/)
      const sku = run.uid('sku')
      expect(sku).toMatch(/^dye-sku-/)
      expect(run.uid('sku')).toBe(sku)
      expect(run.dyes.sku).toBe(sku)
    })
  })

  it('applies the default dye spec to undeclared dyes', async () => {
    await executeRun(init({ dyeSpec: { format: 'numeric', digits: 10 } }), (run) => {
      expect(run.dye).toMatch(/^\d{10}$/)
      expect(run.uid('other')).toMatch(/^\d{10}$/)
    })
  })
})

describe('run.eventually', () => {
  it('retries until the function passes and records the attempts in the trace', async () => {
    const clock = new FakeClock()
    let calls = 0
    const result = await clock.drive(
      executeRun(init({ clock }), (run) =>
        run.eventually(
          'stock',
          () => {
            calls++
            if (calls < 3) throw new Error(`stock is ${6 - calls}`)
            return 'ready'
          },
          { interval: '1s' },
        ),
      ),
    )
    expect(result.value).toBe('ready')
    const entry = result.trace.get('stock')
    expect(entry).toMatchObject({ status: 'ok', kind: 'eventually', detail: { attempts: 3 } })
    expect(entry?.at?.precisionMs).toBe(1_000)
  })

  it('explains a timeout with the last error, and keeps it as the cause', async () => {
    const clock = new FakeClock()
    const lastError = new Error('expected 5 to be 3')
    const error = (await clock
      .drive(
        executeRun(init({ clock }), (run) =>
          run.eventually(
            'stock',
            () => {
              throw lastError
            },
            { within: '3s', interval: '1s' },
          ),
        ),
      )
      .catch((e: unknown) => e)) as DyeTimeoutError
    expect(error).toBeInstanceOf(DyeTimeoutError)
    expect(error.cause).toBe(lastError)
    expect(error.message).toMatch(/^eventually "stock" still failing after 3s \(4 tries\)/)
    expect(error.message).toContain('last error: expected 5 to be 3')
    expect(error.message).toContain('stuck at stock')
  })
})

describe('run.eventually with HTTP', () => {
  let stub: StubServer
  let stock = 5

  beforeAll(async () => {
    stub = await startStubServer({
      'GET /skus/:id': () => {
        if (stock > 3) stock--
        return { body: { stock } }
      },
    })
  })

  afterAll(async () => {
    await stub.close()
  })

  it('labels the trace entry with the request and reports the last response on failure', async () => {
    stock = 5
    const result = await executeRun(init(), (run) =>
      run.eventually(
        'stock',
        async () => {
          const res = await run.http.get(`${stub.url}/skus/1`)
          expect(res.body.stock).toBe(3)
        },
        { interval: '5ms' },
      ),
    )
    expect(result.trace.get('stock')?.label).toBe('GET /skus/1')
    expect(result.trace.get('stock')?.detail.attempts).toBe(2)
    expect(result.report.exchanges[0]?.url).toBe(`${stub.url}/skus/1`)

    const error = (await executeRun(init(), (run) =>
      run.eventually(
        'stock',
        async () => {
          const res = await run.http.get(`${stub.url}/skus/1`)
          expect(res.body.stock).toBe(0)
        },
        { within: '50ms', interval: '10ms' },
      ),
    ).catch((e: unknown) => e)) as Error
    expect(error.message).toContain(`last request: GET ${stub.url}/skus/1 → 200 {"stock":3}`)
  })

  it('sends the marker header with the run id', async () => {
    const result = await executeRun(init(), (run) => run.http.get(`${stub.url}/skus/1`))
    expect(result.value.status).toBe(200)
    expect(stub.requests.at(-1)?.headers['x-dye-test-run']).toBe(result.report.runId)
  })
})
