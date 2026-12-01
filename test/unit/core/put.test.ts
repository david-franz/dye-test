import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type AdapterContext,
  type AdapterSession,
  defineRef,
  type LookupResult,
  type PutInput,
  type RefName,
  type SourceAdapter,
} from '../../../src/core/adapters'
import { readLedgers, replayLedger } from '../../../src/core/cleanup/ledger'
import { DyeConfigError, DyeGuardError } from '../../../src/core/errors'
import { defineFlow } from '../../../src/core/flow'
import { createLogger } from '../../../src/core/log'
import { executeRun, type RunInit } from '../../../src/core/run/run'
import { makeTempDir, type TempDir } from '../../helpers/temp'

/** A source adapter that records what it's asked to do. */
function fakeSource(options: { failPut?: Error; cleanup?: boolean } = {}) {
  const calls = {
    resolve: [] as string[],
    put: [] as { ctx: AdapterContext; input: PutInput; target: string }[],
    cleanup: [] as { ctx: AdapterContext; input: unknown }[],
  }
  const adapter: SourceAdapter = {
    service: 'fake',
    scheme: 'fake',
    async resolve(ctx, name) {
      calls.resolve.push(name)
      if (name === 'missing') throw new DyeConfigError('fake missing does not exist')
      return {
        service: 'fake',
        name: name.replace(/^arn:.*\//, ''),
        target: `target:${name}`,
        account: ctx.account,
        region: ctx.environment.region,
        fifo: false,
      }
    },
    async put(ctx, target, input) {
      calls.put.push({ ctx, input, target: target.target })
      if (options.failPut) throw options.failPut
      return {
        meta: { messageId: `m${calls.put.length}` },
        ...(options.cleanup === false
          ? {}
          : { cleanup: { service: 'fake', command: 'Delete', input: { id: calls.put.length } } }),
      }
    },
    async cleanup(ctx, descriptor) {
      calls.cleanup.push({ ctx, input: descriptor.input })
    },
  }
  return { adapter, calls }
}

const ref = (adapter: SourceAdapter, name: RefName, key?: unknown) =>
  defineRef({
    service: 'fake',
    name,
    adapter,
    source: adapter,
    ...(key !== undefined ? { key: key as never } : {}),
  })

let dir: TempDir
beforeEach(async () => {
  dir = await makeTempDir()
})
afterEach(async () => {
  await dir.remove()
})

const init = (overrides: Partial<RunInit> = {}): RunInit => ({
  name: 'puts',
  owner: 'tester',
  environment: {
    name: 'dev',
    region: 'ap-southeast-2',
    accountId: '111111111111',
    localstack: false,
  },
  vars: { stage: 'dev' },
  ledgerDir: join(dir.path, 'ledger'),
  ...overrides,
})

describe('defineFlow', () => {
  const { adapter } = fakeSource()

  it('accepts sources and checkpoints', () => {
    const flow = defineFlow('orders', { sources: { ordersIn: ref(adapter, 'orders-in') } })
    expect(Object.keys(flow.sources)).toEqual(['ordersIn'])
    expect(Object.isFrozen(flow.sources)).toBe(true)
  })

  it('refuses things that are not sources or checkpoints', () => {
    expect(() => defineFlow('orders', { sources: { x: 'orders-in' as never } })).toThrow(
      'Flow "orders": source "x" isn\'t a source.',
    )
    expect(() =>
      defineFlow('orders', { checkpoints: { x: ref(adapter, 'orders-in') as never } }),
    ).toThrow('Flow "orders": checkpoint "x" isn\'t a checkpoint.')
  })

  it('checks that after names another source or checkpoint', () => {
    const lookup = (after?: string) =>
      defineRef({
        service: 'fake',
        name: 't',
        adapter,
        checkpoint: {
          kind: 'lookup' as const,
          adapter: { ...adapter, lookup: async (): Promise<LookupResult> => ({ found: false }) },
          key: {},
          options: after ? { after } : {},
        },
      })
    const sources = { ordersIn: ref(adapter, 'orders-in') }
    expect(() =>
      defineFlow('orders', { sources, checkpoints: { stored: lookup('ordersIn') } }),
    ).not.toThrow()
    expect(() =>
      defineFlow('orders', { sources, checkpoints: { stored: lookup('stored') } }),
    ).toThrow('checkpoint "stored" has after: "stored", which isn\'t another source or checkpoint')
    expect(() =>
      defineFlow('orders', { sources, checkpoints: { stored: lookup('nope') } }),
    ).toThrow('(ordersIn, stored)')
  })
})

describe('run.put', () => {
  it('resolves the source, puts, traces and returns the result', async () => {
    const { adapter, calls } = fakeSource()
    const flow = defineFlow('orders', {
      sources: { ordersIn: ref(adapter, ({ vars }) => `orders-in-${vars.stage}`) },
    })
    const result = await executeRun(init({ flow }), async (run) => {
      const put = await run.put('ordersIn', { orderId: run.dye })
      return { put, run: { id: run.id, dye: run.dye } }
    })
    const { put, run } = result.value
    expect(calls.resolve).toEqual(['orders-in-dev'])
    expect(calls.put[0]?.target).toBe('target:orders-in-dev')
    expect(calls.put[0]?.input).toEqual({
      payload: { orderId: run.dye },
      options: {},
      marker: run.id,
      dye: run.dye,
    })
    expect(put).toMatchObject({ id: 'ordersIn', meta: { messageId: 'm1' } })
    expect(put.at).toMatchObject({ clock: 'local', source: 'request midpoint' })
    expect(result.trace.get('ordersIn')).toMatchObject({
      kind: 'put',
      label: 'put fake orders-in-dev',
      status: 'ok',
      detail: { meta: { messageId: 'm1' } },
    })
  })

  it('names ad-hoc puts after the resource, and repeated puts with a suffix', async () => {
    const { adapter } = fakeSource({ cleanup: false })
    const result = await executeRun(init(), async (run) => {
      const source = ref(adapter, 'arn:aws:fake:ap-southeast-2:111111111111:thing/uploads')
      const first = await run.put(source, 'a')
      const second = await run.put(source, 'b')
      const named = await run.put(source, 'c', { id: 'third' })
      return [first.id, second.id, named.id]
    })
    expect(result.value).toEqual(['uploads', 'uploads#2', 'third'])
    expect(result.trace.get('uploads')?.label).toBe('put fake uploads')
  })

  it('passes options, the default key, and the marker setting to the adapter', async () => {
    const { adapter, calls } = fakeSource({ cleanup: false })
    const bucket = ref(adapter, 'uploads', ({ dye }: { dye: string }) => `incoming/${dye}.json`)
    await executeRun(init({ marker: false }), async (run) => {
      await run.put(bucket, 'x', { contentType: 'text/plain' })
      await run.put(bucket, 'y', { key: 'explicit', marker: true })
    })
    expect(calls.put[0]?.input.options).toEqual({
      contentType: 'text/plain',
      key: expect.stringMatching(/^incoming\/dye-[0-9a-z]{26}\.json$/),
    })
    expect(calls.put[0]?.input.marker).toBe(false)
    expect(calls.put[1]?.input.options.key).toBe('explicit')
    expect(calls.put[1]?.input.marker).toMatch(/^tester-/)
  })

  it('cleans up what it wrote, through the ledger, at the end of the run', async () => {
    const { adapter, calls } = fakeSource()
    const result = await executeRun(init(), async (run) => {
      await run.put(ref(adapter, 'uploads'), 'x')
      expect(await readLedgers(join(dir.path, 'ledger'))).toEqual([
        expect.objectContaining({
          pending: [
            expect.objectContaining({
              kind: 'aws',
              name: 'fake.Delete',
              data: { service: 'fake', command: 'Delete', input: { id: 1 } },
            }),
          ],
        }),
      ])
    })
    expect(calls.cleanup.map((c) => c.input)).toEqual([{ id: 1 }])
    expect(calls.cleanup[0]?.ctx.signal).toBeUndefined()
    expect(result.report.cleanup).toEqual([
      expect.objectContaining({ label: 'delete uploads', status: 'ok' }),
    ])
    expect(await readdir(join(dir.path, 'ledger'))).toEqual([])
  })

  it('skips cleanup when asked', async () => {
    const { adapter, calls } = fakeSource()
    const result = await executeRun(init(), (run) =>
      run.put(ref(adapter, 'uploads'), 'x', { cleanup: false }),
    )
    expect(calls.cleanup).toEqual([])
    expect(result.report.cleanup).toEqual([])
  })

  it('gives adapters the run signal, the session identity and the ARN guard', async () => {
    const { adapter, calls } = fakeSource({ cleanup: false })
    const session: AdapterSession = {
      account: '000000000000',
      partition: 'aws',
      allowedAccounts: ['000000000000'],
      resolved: new Map(),
    }
    await executeRun(init({ adapterSession: session }), (run) => run.put(ref(adapter, 'q'), 'x'))
    const ctx = calls.put[0]?.ctx
    expect(ctx?.signal).toBeInstanceOf(AbortSignal)
    expect(ctx?.account).toBe('000000000000')
    expect(() => ctx?.guard.assertArn('arn:aws:sqs:us-east-1:000000000000:q')).not.toThrow()
    expect(() => ctx?.guard.assertArn('arn:aws:sqs:us-east-1:111111111111:q')).toThrow(
      DyeGuardError,
    )
  })

  it('resolves each resource once per session, and retries failed resolutions', async () => {
    const { adapter, calls } = fakeSource({ cleanup: false })
    const session: AdapterSession = {
      account: '111111111111',
      partition: 'aws',
      allowedAccounts: ['111111111111'],
      resolved: new Map(),
    }
    for (let i = 0; i < 2; i++) {
      await executeRun(init({ adapterSession: session }), (run) =>
        run.put(ref(adapter, 'orders'), 'x'),
      )
    }
    expect(calls.resolve).toEqual(['orders'])
    for (let i = 0; i < 2; i++) {
      await executeRun(init({ adapterSession: session }), (run) =>
        run.put(ref(adapter, 'missing'), 'x'),
      ).catch(() => {})
    }
    expect(calls.resolve).toEqual(['orders', 'missing', 'missing'])
  })

  it('fails the trace entry when the put fails', async () => {
    const { adapter } = fakeSource({ failPut: new Error('throttled') })
    const error = (await executeRun(init(), (run) => run.put(ref(adapter, 'orders'), 'x')).catch(
      (e: unknown) => e,
    )) as Error
    expect(error.message).toMatch(/^throttled\n\n✗ puts/)
    expect(error.message).toContain('stuck at orders')
  })

  it('explains names it cannot find', async () => {
    const { adapter } = fakeSource()
    const flow = defineFlow('orders', { sources: { ordersIn: ref(adapter, 'orders-in') } })
    await expect(
      executeRun(init({ flow }), (run) => run.put('nope' as never, 'x')),
    ).rejects.toThrow('"nope" isn\'t a source in flow "orders". Sources: ordersIn.')
    await expect(executeRun(init(), (run) => run.put('ordersIn' as never, 'x'))).rejects.toThrow(
      'run.put("ordersIn") uses a name, but this run has no flow.',
    )
    await expect(
      executeRun(init(), (run) =>
        run.put(
          ref(adapter, () => ''),
          'x',
        ),
      ),
    ).rejects.toThrow('A fake name resolved to "".')
  })
})

describe('after a crash', () => {
  // A zero cleanup budget skips every cleanup, leaving the ledger as a dead process would.
  const crashed = () => init({ cleanupTimeout: 0, log: createLogger('silent') })

  it('the ledger keeps what puts wrote, and replay deletes it', async () => {
    const { adapter, calls } = fakeSource()
    await executeRun(crashed(), (run) => run.put(ref(adapter, 'uploads'), 'x'))
    expect(calls.cleanup).toEqual([])

    const [ledger] = await readLedgers(join(dir.path, 'ledger'))
    expect(ledger?.pending.map((e) => [e.kind, e.name])).toEqual([['aws', 'fake.Delete']])
    const replayed: unknown[] = []
    const results = await replayLedger(ledger as NonNullable<typeof ledger>, {
      aws: async (descriptor) => {
        replayed.push(descriptor)
      },
    })
    expect(results.map((r) => r.status)).toEqual(['ok'])
    expect(replayed).toEqual([{ service: 'fake', command: 'Delete', input: { id: 1 } }])
    expect(await readdir(join(dir.path, 'ledger'))).toEqual([])
  })

  it('reports aws entries it has no AWS session for', async () => {
    const { adapter } = fakeSource()
    await executeRun(crashed(), (run) => run.put(ref(adapter, 'uploads'), 'x'))
    const [ledger] = await readLedgers(join(dir.path, 'ledger'))
    const results = await replayLedger(ledger as NonNullable<typeof ledger>, {})
    expect(results).toEqual([
      expect.objectContaining({ status: 'unknown', error: 'no AWS session to replay it with' }),
    ])
  })
})

describe('run.reach', () => {
  it('needs a checkpoint', async () => {
    const { adapter } = fakeSource()
    await expect(
      executeRun(init(), (run) => run.reach(ref(adapter, 'q') as never)),
    ).rejects.toThrow('run.reach needs a checkpoint name from the flow')
  })
})

describe('marker', () => {
  it('uses the run id', async () => {
    const { adapter, calls } = fakeSource({ cleanup: false })
    const put = vi.spyOn(adapter, 'put')
    await executeRun(init(), (run) => run.put(ref(adapter, 'q'), 'x'))
    expect(put).toHaveBeenCalledOnce()
    expect(calls.put[0]?.input.marker).toMatch(/^tester-[0-9a-z]{26}$/)
  })
})
