import { appendFile, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { CleanupDescriptor } from '../adapters'
import { errorSummary } from '../errors'
import type { SharedLedgerStore } from '../ports'
import type { Fixture, FixtureContext, Json } from './fixture'
import { type HttpCleanup, isHttpCleanup } from './http'

/**
 * The ledger (spec §11.2): one JSONL file per run under `.dye/ledger/`, written as each thing that
 * needs cleaning up is created, so cleanup can be replayed after a crash. Append-only, so a crash
 * mid-write loses at most the last line.
 */
export interface LedgerEntry {
  type: 'entry'
  id: string
  runId: string
  owner: string
  environment: string
  /** `fixture`: the fixture's data. `aws`: a CleanupDescriptor. `http`: an HttpCleanup (YAML). */
  kind: 'fixture' | 'aws' | 'http'
  name: string
  data: Json
  createdAt: number
}

interface DoneLine {
  type: 'done'
  id: string
  at: number
}

export interface LedgerMeta {
  runId: string
  owner: string
  environment: string
}

/** A run's ledger in the shared store: every entry, and the ids of those completed. */
interface SharedLedgerDocument {
  version: 1
  runId: string
  entries: LedgerEntry[]
  done: string[]
}

/** Copies a run's ledger to a shared store as it changes (spec §11.2). */
export interface LedgerMirror {
  store: SharedLedgerStore
  /** A failed copy doesn't fail the run: the local ledger still has everything. */
  onError: (error: unknown) => void
}

/**
 * Writes one run's ledger. Creates the file on first use, so runs with nothing to clean leave none.
 * With a mirror, the shared copy is replaced after each change and removed with the file.
 */
export class LocalLedger {
  readonly file: string
  readonly #dir: string
  readonly #meta: LedgerMeta
  readonly #pending = new Set<string>()
  readonly #entries: LedgerEntry[] = []
  readonly #done: string[] = []
  readonly #mirror: LedgerMirror | undefined
  #mirrorFailed = false
  #count = 0
  #writes: Promise<void> = Promise.resolve()

  constructor(dir: string, meta: LedgerMeta, mirror?: LedgerMirror) {
    this.#dir = dir
    this.#meta = meta
    this.#mirror = mirror
    this.file = join(dir, `${meta.runId}.jsonl`)
  }

  /** Records something to clean up. Returns its id, for {@link done}. */
  async record(
    kind: LedgerEntry['kind'],
    name: string,
    data: Json,
    now = Date.now(),
  ): Promise<string> {
    const id = `e${++this.#count}`
    const entry: LedgerEntry = {
      type: 'entry',
      id,
      ...this.#meta,
      kind,
      name,
      data,
      createdAt: now,
    }
    this.#pending.add(id)
    this.#entries.push(entry)
    await this.#append(entry)
    return id
  }

  async done(id: string, now = Date.now()): Promise<void> {
    this.#pending.delete(id)
    this.#done.push(id)
    const line: DoneLine = { type: 'done', id, at: now }
    await this.#append(line)
  }

  get pending(): number {
    return this.#pending.size
  }

  /** Removes the file once everything is cleaned up. Returns true if the file is kept. */
  async finish(): Promise<boolean> {
    await this.#writes
    if (this.#count === 0) return false
    if (this.#pending.size > 0) return true
    await rm(this.file, { force: true })
    await this.#mirrored(() => this.#mirror?.store.remove(this.#meta.runId))
    return false
  }

  #append(line: LedgerEntry | DoneLine): Promise<void> {
    // Serialise writes so lines never interleave, and the shared copy is never older than a
    // previous one.
    this.#writes = this.#writes.then(async () => {
      await mkdir(this.#dir, { recursive: true })
      await appendFile(this.file, `${JSON.stringify(line)}\n`)
      await this.#mirrored(() =>
        this.#mirror?.store.write(
          this.#meta.runId,
          sharedDocument(this.#meta.runId, this.#entries, this.#done),
        ),
      )
    })
    return this.#writes
  }

  async #mirrored(write: () => Promise<void> | undefined): Promise<void> {
    if (!this.#mirror) return
    try {
      await write()
    } catch (error) {
      // Once is enough: every later write would fail the same way.
      if (!this.#mirrorFailed) this.#mirror.onError(error)
      this.#mirrorFailed = true
    }
  }
}

function sharedDocument(runId: string, entries: LedgerEntry[], done: string[]): string {
  const document: SharedLedgerDocument = { version: 1, runId, entries, done }
  return `${JSON.stringify(document)}\n`
}

export interface LedgerFile {
  runId: string
  /** Where it is: a local path, or the shared store's location and the run id. */
  file: string
  /** Entries without a matching `done` line. */
  pending: LedgerEntry[]
  /** The earliest entry, for age checks. */
  createdAt: number
  /** How replay records progress. Default: append `done` lines to the local file, then delete it. */
  persist?: LedgerPersistence
}

/** Records a replay's progress where the ledger is kept. */
export interface LedgerPersistence {
  markDone(ids: readonly string[]): Promise<void>
  /** Everything is cleaned up. */
  remove(): Promise<void>
}

function localPersistence(file: string): LedgerPersistence {
  return {
    async markDone(ids) {
      const at = Date.now()
      const lines = ids.map((id) => JSON.stringify({ type: 'done', id, at }))
      await appendFile(file, `${lines.join('\n')}\n`)
    },
    remove: () => rm(file, { force: true }),
  }
}

/**
 * Ledgers in the shared store (spec §11.2). Documents that aren't ledgers are skipped, so the
 * prefix can be shared with other files.
 */
export async function readSharedLedgers(store: SharedLedgerStore): Promise<LedgerFile[]> {
  const files: LedgerFile[] = []
  for (const { runId, body } of await store.list()) {
    let document: SharedLedgerDocument
    try {
      document = JSON.parse(body)
    } catch {
      continue
    }
    if (document?.version !== 1 || !Array.isArray(document.entries)) continue
    const done = new Set(document.done ?? [])
    files.push({
      runId,
      file: `${store.location}${runId}.json`,
      pending: document.entries.filter((e) => !done.has(e.id)),
      createdAt: Math.min(...document.entries.map((e) => e.createdAt), Number.POSITIVE_INFINITY),
      persist: {
        async markDone(ids) {
          for (const id of ids) done.add(id)
          await store.write(runId, sharedDocument(runId, document.entries, [...done]))
        },
        remove: () => store.remove(runId),
      },
    })
  }
  return files
}

/**
 * A ledger found both on this machine and in the shared store (a run that died here): replayed
 * once, from the local file, with progress recorded in both places.
 */
export function mergeLedgers(local: LedgerFile, shared: LedgerFile): LedgerFile {
  const a = local.persist ?? localPersistence(local.file)
  const b = shared.persist ?? localPersistence(shared.file)
  return {
    ...local,
    persist: {
      async markDone(ids) {
        await a.markDone(ids)
        await b.markDone(ids)
      },
      async remove() {
        await a.remove()
        await b.remove()
      },
    },
  }
}

/** Reads every ledger under `dir`. Unreadable trailing lines (a crash mid-write) are skipped. */
export async function readLedgers(dir: string): Promise<LedgerFile[]> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const files: LedgerFile[] = []
  for (const name of names.filter((n) => n.endsWith('.jsonl')).sort()) {
    const file = join(dir, name)
    const entries = new Map<string, LedgerEntry>()
    const done = new Set<string>()
    for (const line of (await readFile(file, 'utf8')).split('\n')) {
      if (!line.trim()) continue
      let parsed: LedgerEntry | DoneLine
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }
      if (parsed.type === 'entry') entries.set(parsed.id, parsed)
      else if (parsed.type === 'done') done.add(parsed.id)
    }
    const all = [...entries.values()]
    files.push({
      runId: name.slice(0, -'.jsonl'.length),
      file,
      pending: all.filter((e) => !done.has(e.id)),
      createdAt: Math.min(...all.map((e) => e.createdAt), Number.POSITIVE_INFINITY),
    })
  }
  return files
}

/** Ledgers with something left to clean up, older than `olderThanMs` (spec §11.3). */
export async function findStaleLedgers(
  dir: string,
  options: { olderThanMs: number; now?: number },
): Promise<LedgerFile[]> {
  const now = options.now ?? Date.now()
  return (await readLedgers(dir)).filter(
    (ledger) => ledger.pending.length > 0 && now - ledger.createdAt >= options.olderThanMs,
  )
}

export interface ReplayResult {
  runId: string
  entry: LedgerEntry
  status: 'ok' | 'failed' | 'unknown'
  error?: string
}

export interface ReplayOptions {
  /** Fixture delete hooks by name, for `fixture` entries. */
  registry?: ReadonlyMap<string, Fixture>
  context?: FixtureContext
  /** Runs an `aws` entry's cleanup descriptor through its adapter (src/aws/replay.ts). */
  aws?: (descriptor: CleanupDescriptor) => Promise<void>
  /** Sends an `http` entry's request: an inline YAML fixture's delete (spec §8.3). */
  http?: (request: HttpCleanup) => Promise<void>
}

/**
 * Replays a dead run's pending cleanups: fixture deletes are looked up by name in `registry`, and
 * `aws` entries go to the `aws` handler. Each success is marked done; the file is removed once
 * nothing is left.
 */
export async function replayLedger(
  ledger: LedgerFile,
  options: ReplayOptions,
): Promise<ReplayResult[]> {
  const results: ReplayResult[] = []
  const done: string[] = []
  // Last in, first out, like a live run.
  for (const entry of [...ledger.pending].reverse()) {
    const unknown = (error: string) => {
      results.push({ runId: ledger.runId, entry, status: 'unknown', error })
    }
    let replay: (() => Promise<void>) | undefined
    if (entry.kind === 'fixture') {
      const fixture = options.registry?.get(entry.name)
      const context = options.context
      if (!fixture || !context) {
        unknown(`no fixture named "${entry.name}" in the config's fixtures modules`)
        continue
      }
      replay = async () => fixture.delete(context, entry.data)
    } else if (entry.kind === 'aws') {
      const aws = options.aws
      if (!aws) {
        unknown('no AWS session to replay it with')
        continue
      }
      replay = () => aws(entry.data as unknown as CleanupDescriptor)
    } else if (entry.kind === 'http') {
      const http = options.http
      if (!http || !isHttpCleanup(entry.data)) {
        unknown(http ? "its request isn't readable" : 'no HTTP clients to replay it with')
        continue
      }
      const request = entry.data
      replay = () => http(request)
    } else {
      unknown(`can't replay ${entry.kind} entries yet`)
      continue
    }
    try {
      await replay()
      done.push(entry.id)
      results.push({ runId: ledger.runId, entry, status: 'ok' })
    } catch (error) {
      results.push({ runId: ledger.runId, entry, status: 'failed', error: errorSummary(error) })
    }
  }
  const persist = ledger.persist ?? localPersistence(ledger.file)
  if (done.length === ledger.pending.length) await persist.remove()
  else if (done.length > 0) await persist.markDone(done)
  return results
}
