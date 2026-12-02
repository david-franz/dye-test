import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CleanupDescriptor } from '../../../src/core/adapters'
import { clearConfigCache } from '../../../src/core/config/load'
import { createLogger } from '../../../src/core/log'
import { type Session, SessionCache } from '../../../src/core/session'
import { autoSweep, formatSweep, type SweepDeps, sweep } from '../../../src/core/sweep'
import type { SweepFilter, TapAdapter } from '../../../src/core/taps/types'
import { fakeConnector, memoryLedgerStore } from '../../helpers/fake-connector'
import { configSource, makeTempDir, type TempDir } from '../../helpers/temp'

let dir: TempDir
beforeEach(async () => {
  dir = await makeTempDir()
  clearConfigCache()
})
afterEach(async () => {
  await dir.remove()
})

async function session(
  extra: Record<string, unknown> = {},
  connector = fakeConnector(),
): Promise<Session> {
  const config = {
    environments: { local: { region: 'us-east-1', localstack: true, createTaps: true } },
    defaultEnvironment: 'local',
    allowedAccounts: [],
    ...extra,
  }
  const file = await dir.write('dye.config.ts', configSource(config))
  return new SessionCache(connector).get({
    configFile: file,
    processEnv: { DYE_OWNER: 'tester', DYE_CACHE_DIR: dir.path },
    log: createLogger('silent'),
  })
}

function deps(filters: SweepFilter[] = [], replayed: CleanupDescriptor[] = []): SweepDeps {
  const adapter = {
    service: 'fake',
    async sweep(_ctx, filter) {
      filters.push(filter)
      return [{ kind: 'tap', name: 'dyetest-tester-x-0', reason: 'idle 3h', status: 'removed' }]
    },
  } as TapAdapter
  return {
    tapAdapters: [adapter],
    replayer: () => async (descriptor) => {
      replayed.push(descriptor)
    },
    env: { DYE_CACHE_DIR: dir.path },
  }
}

async function ledger(runId: string, owner: string, ageMs: number) {
  const entry = {
    type: 'entry',
    id: 'e1',
    runId,
    owner,
    environment: 'local',
    kind: 'aws',
    name: 's3.DeleteObject',
    data: { service: 's3', command: 'DeleteObject', input: { Bucket: 'b', Key: runId } },
    createdAt: Date.now() - ageMs,
  }
  await dir.write(join('.dye', 'ledger', `${runId}.jsonl`), `${JSON.stringify(entry)}\n`)
}

describe('sweep', () => {
  it('refuses other owners without an age, and two "only" flags at once', async () => {
    const s = await session()
    await expect(sweep(s, deps(), { allOwners: true })).rejects.toThrow(
      '--all-owners needs --older-than',
    )
    await expect(sweep(s, deps(), { tapsOnly: true, ledgerOnly: true })).rejects.toThrow(
      'would sweep nothing',
    )
  })

  it("sweeps taps with the owner and maxIdle, and replays your dead runs' ledgers", async () => {
    const s = await session({ taps: { maxIdle: '3h' } })
    await ledger('tester-old', 'tester', 2 * 3_600_000)
    await ledger('tester-new', 'tester', 60_000)
    await ledger('other-old', 'other', 2 * 3_600_000)
    const filters: SweepFilter[] = []
    const replayed: CleanupDescriptor[] = []
    const report = await sweep(s, deps(filters, replayed))
    expect(filters[0]).toMatchObject({
      owner: 'tester',
      allOwners: false,
      olderThanMs: 3 * 3_600_000,
    })
    expect(report.ledgers.map((l) => [l.runId, l.status])).toEqual([['tester-old', 'replayed']])
    expect(replayed.map((d) => d.input)).toEqual([{ Bucket: 'b', Key: 'tester-old' }])
    expect((await readdir(join(dir.path, '.dye', 'ledger'))).sort()).toEqual([
      'other-old.jsonl',
      'tester-new.jsonl',
    ])
    expect(formatSweep(report)).toEqual([
      'removed      tap dyetest-tester-x-0 (idle 3h)',
      'replayed     ledger of run tester-old (1 entry)',
    ])
  })

  it("replays dead runs' ledgers from the shared store, once each", async () => {
    const store = memoryLedgerStore()
    const s = await session(
      { ledger: { s3: { bucket: 'ci-ledger' } } },
      fakeConnector({ ledgerStore: store }),
    )
    const document = (runId: string, owner: string, ageMs: number) =>
      JSON.stringify({
        version: 1,
        runId,
        done: [],
        entries: [
          {
            type: 'entry',
            id: 'e1',
            runId,
            owner,
            environment: 'local',
            kind: 'aws',
            name: 's3.DeleteObject',
            data: { service: 's3', command: 'DeleteObject', input: { Bucket: 'b', Key: runId } },
            createdAt: Date.now() - ageMs,
          },
        ],
      })
    // Another CI job's dead run; a live one; someone else's; and one that died on this machine too.
    store.documents.set('tester-elsewhere', document('tester-elsewhere', 'tester', 2 * 3_600_000))
    store.documents.set('tester-live', document('tester-live', 'tester', 60_000))
    store.documents.set('other-dead', document('other-dead', 'other', 2 * 3_600_000))
    store.documents.set('tester-here', document('tester-here', 'tester', 2 * 3_600_000))
    await ledger('tester-here', 'tester', 2 * 3_600_000)

    const replayed: CleanupDescriptor[] = []
    const report = await sweep(s, deps([], replayed), { ledgerOnly: true })
    expect(store.settings).toEqual({ bucket: 'ci-ledger', prefix: 'dye-test/ledger' })
    expect(report.ledgers.map((l) => [l.runId, l.status]).sort()).toEqual([
      ['tester-elsewhere', 'replayed'],
      ['tester-here', 'replayed'],
    ])
    expect(replayed.map((d) => (d.input as { Key: string }).Key).sort()).toEqual([
      'tester-elsewhere',
      'tester-here',
    ])
    expect([...store.documents.keys()].sort()).toEqual(['other-dead', 'tester-live'])
    expect(await readdir(join(dir.path, '.dye', 'ledger'))).toEqual([])
  })

  it('lists without replaying on a dry run, and takes an explicit age', async () => {
    const s = await session()
    await ledger('tester-a', 'tester', 10 * 60_000)
    const filters: SweepFilter[] = []
    const replayed: CleanupDescriptor[] = []
    const report = await sweep(s, deps(filters, replayed), { dryRun: true, olderThanMs: 60_000 })
    expect(filters[0]).toMatchObject({ dryRun: true, olderThanMs: 60_000 })
    expect(report.ledgers.map((l) => l.status)).toEqual(['would replay'])
    expect(replayed).toEqual([])
  })

  it('sweeps taps automatically unless sweep.auto is off, and only warns on failure', async () => {
    const off = await session({ sweep: { auto: 'off' } })
    expect(await autoSweep(off, deps())).toBeUndefined()
    clearConfigCache()
    const on = await session()
    const report = await autoSweep(on, deps())
    expect(report?.taps).toHaveLength(1)
    expect(report?.ledgers).toEqual([])
    const broken = {
      ...deps(),
      tapAdapters: [
        {
          service: 'x',
          sweep: async () => {
            throw new Error('denied')
          },
        } as unknown as TapAdapter,
      ],
    }
    expect(await autoSweep(on, broken)).toBeUndefined()
  })

  it("doesn't sweep taps where createTaps is off, but still replays ledgers with auto: all", async () => {
    const noTaps = { environments: { local: { region: 'us-east-1', localstack: true } } }
    const filters: SweepFilter[] = []
    expect(await autoSweep(await session(noTaps), deps(filters))).toBeUndefined()
    clearConfigCache()
    const all = await autoSweep(await session({ ...noTaps, sweep: { auto: 'all' } }), deps(filters))
    expect(all?.taps).toEqual([])
    expect(all?.ledgers).toEqual([])
    expect(filters).toEqual([])
  })
})
