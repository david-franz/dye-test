import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkCommand } from '../../../src/aws/allowlist'
import { ledgerAllowlist } from '../../../src/aws/ledger-s3'
import {
  LocalLedger,
  mergeLedgers,
  readLedgers,
  readSharedLedgers,
  replayLedger,
} from '../../../src/core/cleanup/ledger'
import { memoryLedgerStore } from '../../helpers/fake-connector'
import { makeTempDir, type TempDir } from '../../helpers/temp'

let dir: TempDir
beforeEach(async () => {
  dir = await makeTempDir()
})
afterEach(async () => {
  await dir.remove()
})

const META = { runId: 'tester-abc', owner: 'tester', environment: 'ci' }
const descriptor = (key: string) => ({
  service: 's3',
  command: 'DeleteObject',
  input: { Bucket: 'b', Key: key },
})

describe('a ledger with a shared copy', () => {
  it('copies every change, and removes the copy when the run finishes clean', async () => {
    const store = memoryLedgerStore()
    const errors: unknown[] = []
    const ledger = new LocalLedger(dir.path, META, { store, onError: (e) => errors.push(e) })

    const a = await ledger.record('aws', 's3.DeleteObject', descriptor('a'), 1_000)
    await ledger.record(
      'http',
      'sku',
      { api: 'inventory', method: 'DELETE', path: '/skus/1' },
      2_000,
    )
    let copy = JSON.parse(store.documents.get(META.runId) ?? '{}')
    expect(copy).toMatchObject({ version: 1, runId: META.runId, done: [] })
    expect(copy.entries.map((e: { id: string; createdAt: number }) => [e.id, e.createdAt])).toEqual(
      [
        ['e1', 1_000],
        ['e2', 2_000],
      ],
    )
    expect(copy.entries[0]).toMatchObject({ owner: 'tester', environment: 'ci', kind: 'aws' })

    await ledger.done(a)
    copy = JSON.parse(store.documents.get(META.runId) ?? '{}')
    expect(copy.done).toEqual(['e1'])

    // One left: both copies stay for sweep.
    expect(await ledger.finish()).toBe(true)
    expect(store.documents.has(META.runId)).toBe(true)

    const clean = new LocalLedger(
      dir.path,
      { ...META, runId: 'tester-clean' },
      {
        store,
        onError: (e) => errors.push(e),
      },
    )
    await clean.done(await clean.record('aws', 's3.DeleteObject', descriptor('x')))
    expect(await clean.finish()).toBe(false)
    expect(store.documents.has('tester-clean')).toBe(false)
    expect(await readdir(dir.path)).toEqual(['tester-abc.jsonl'])
    expect(errors).toEqual([])
  })

  it("keeps the run going when the copy can't be written, and says so once", async () => {
    const store = memoryLedgerStore({ fail: new Error('AccessDenied') })
    const errors: unknown[] = []
    const ledger = new LocalLedger(dir.path, META, { store, onError: (e) => errors.push(e) })
    const id = await ledger.record('aws', 's3.DeleteObject', descriptor('a'))
    await ledger.done(id)
    expect(await ledger.finish()).toBe(false)
    expect(errors).toHaveLength(1)
    expect((errors[0] as Error).message).toBe('AccessDenied')
  })
})

describe('replaying shared ledgers', () => {
  async function deadRun(store: ReturnType<typeof memoryLedgerStore>, runId: string) {
    const ledger = new LocalLedger(
      join(dir.path, runId),
      { ...META, runId },
      {
        store,
        onError: () => {},
      },
    )
    await ledger.record('aws', 's3.DeleteObject', descriptor('first'), 1_000)
    await ledger.record('aws', 's3.DeleteObject', descriptor('second'), 2_000)
    return ledger
  }

  it('reads them, and records progress in the store', async () => {
    const store = memoryLedgerStore()
    await deadRun(store, 'tester-dead')
    store.documents.set('notes', 'not a ledger')
    store.documents.set('other', JSON.stringify({ version: 2 }))

    const [shared, ...rest] = await readSharedLedgers(store)
    expect(rest).toEqual([])
    expect(shared).toMatchObject({
      runId: 'tester-dead',
      file: 's3://ledger-bucket/dye-test/ledger/tester-dead.json',
      createdAt: 1_000,
    })
    expect(shared?.pending.map((e) => e.id)).toEqual(['e1', 'e2'])

    // The newest entry fails, the oldest is cleaned up: only it is marked done.
    const sent: string[] = []
    const results = await replayLedger(shared as never, {
      aws: async (d) => {
        const key = (d.input as { Key: string }).Key
        if (key === 'second') throw new Error('still there')
        sent.push(key)
      },
    })
    expect(results.map((r) => [r.entry.id, r.status])).toEqual([
      ['e2', 'failed'],
      ['e1', 'ok'],
    ])
    expect(sent).toEqual(['first'])
    expect(JSON.parse(store.documents.get('tester-dead') ?? '{}').done).toEqual(['e1'])

    // A later sweep finishes it, and the document goes.
    const [again] = await readSharedLedgers(store)
    expect(again?.pending.map((e) => e.id)).toEqual(['e2'])
    await replayLedger(again as never, { aws: async () => {} })
    expect(store.documents.has('tester-dead')).toBe(false)
  })

  it('replays a run found here and in the store once, and records it in both', async () => {
    const store = memoryLedgerStore()
    await deadRun(store, 'tester-both')
    const [local] = await readLedgers(join(dir.path, 'tester-both'))
    const [shared] = await readSharedLedgers(store)
    let calls = 0
    await replayLedger(mergeLedgers(local as never, shared as never), {
      aws: async () => {
        calls++
      },
    })
    expect(calls).toBe(2)
    expect(store.documents.has('tester-both')).toBe(false)
    expect(await readdir(join(dir.path, 'tester-both'))).toEqual([])
  })

  it('marks progress in the local file too', async () => {
    const store = memoryLedgerStore()
    await deadRun(store, 'tester-part')
    const [local] = await readLedgers(join(dir.path, 'tester-part'))
    const [shared] = await readSharedLedgers(store)
    await replayLedger(mergeLedgers(local as never, shared as never), {
      aws: async (d) => {
        if ((d.input as { Key: string }).Key === 'second') throw new Error('no')
      },
    })
    const text = await readFile(join(dir.path, 'tester-part', 'tester-part.jsonl'), 'utf8')
    expect(text).toContain('"type":"done","id":"e1"')
    expect(JSON.parse(store.documents.get('tester-part') ?? '{}').done).toEqual(['e1'])
  })
})

describe('the ledger client', () => {
  const allowlist = ledgerAllowlist('ci-ledger', 'dye-test/ledger')
  const check = (command: string, input: Record<string, unknown>) => () =>
    checkCommand('s3', command, input, allowlist)

  it('only touches objects under its prefix, in its bucket', () => {
    expect(
      check('PutObject', { Bucket: 'ci-ledger', Key: 'dye-test/ledger/run.json' }),
    ).not.toThrow()
    expect(
      check('GetObject', { Bucket: 'ci-ledger', Key: 'dye-test/ledger/run.json' }),
    ).not.toThrow()
    expect(
      check('DeleteObject', { Bucket: 'ci-ledger', Key: 'dye-test/ledger/r.json' }),
    ).not.toThrow()
    expect(
      check('ListObjectsV2', { Bucket: 'ci-ledger', Prefix: 'dye-test/ledger/' }),
    ).not.toThrow()

    expect(check('PutObject', { Bucket: 'orders', Key: 'dye-test/ledger/run.json' })).toThrow(
      "orders isn't the ledger bucket ci-ledger",
    )
    expect(check('DeleteObject', { Bucket: 'ci-ledger', Key: 'other/run.json' })).toThrow(
      "other/run.json isn't under the ledger prefix dye-test/ledger/",
    )
    expect(check('ListObjectsV2', { Bucket: 'ci-ledger', Prefix: '' })).toThrow('needs Prefix')
    expect(check('DeleteObjects', { Bucket: 'ci-ledger' })).toThrow('only sends')
    expect(check('HeadObject', { Bucket: 'ci-ledger', Key: 'dye-test/ledger/r.json' })).toThrow()
  })
})
