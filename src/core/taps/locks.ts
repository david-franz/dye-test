import { randomUUID } from 'node:crypto'
import { readFileSync, unlinkSync } from 'node:fs'
import { link, mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DyeTapError } from '../errors'
import type { SlotLease } from './types'

/**
 * Lock files for tap slots (spec §9.3): `<dir>/<name>.lock`, created atomically with the process id,
 * so two processes on one machine never share a tap queue. A lock whose process is dead is stale,
 * and is taken over through a short-lived `.takeover` guard so only one claimer can break it.
 */
export interface LockContent {
  pid: number
  /** This module instance: one per process, or per worker thread. */
  instance: string
  at: number
}

const INSTANCE = randomUUID()
const GUARD_STALE_MS = 10_000
const DEFAULT_MAX_SLOTS = 64
const held = new Set<string>()
let exitHook = false

/** True if a process with this id exists (EPERM means it exists but isn't ours to signal). */
export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function parseLock(text: string): LockContent | undefined {
  try {
    const value = JSON.parse(text) as LockContent
    return typeof value.pid === 'number' ? value : undefined
  } catch {
    return undefined
  }
}

async function readLock(file: string): Promise<LockContent | undefined | 'missing'> {
  try {
    return parseLock(await readFile(file, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    throw error
  }
}

/** Creates `file` with our content, atomically: written elsewhere, then hard-linked into place. */
async function createLock(file: string): Promise<boolean> {
  const temp = `${file}.${INSTANCE}.${randomUUID().slice(0, 8)}.tmp`
  const content: LockContent = { pid: process.pid, instance: INSTANCE, at: Date.now() }
  await writeFile(temp, JSON.stringify(content))
  try {
    await link(temp, file)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  } finally {
    await unlink(temp).catch(() => {})
  }
}

/** Breaks a stale lock and takes it, unless another claimer is already doing so. */
async function takeOver(file: string): Promise<boolean> {
  const guard = `${file}.takeover`
  if (!(await createLock(guard))) {
    const age = await stat(guard).then(
      (s) => Date.now() - s.mtimeMs,
      () => 0,
    )
    if (age < GUARD_STALE_MS) return false
    await unlink(guard).catch(() => {})
    if (!(await createLock(guard))) return false
  }
  try {
    const current = await readLock(file)
    if (current !== 'missing' && current !== undefined && isAlive(current.pid)) return false
    await unlink(file).catch(() => {})
    return await createLock(file)
  } finally {
    await unlink(guard).catch(() => {})
  }
}

function hold(file: string): void {
  held.add(file)
  if (!exitHook) {
    exitHook = true
    // A normal exit removes our locks; after a crash they're stale and can be taken over.
    process.once('exit', () => {
      for (const lock of held) {
        try {
          const content = parseLock(readFileSync(lock, 'utf8'))
          if (content?.instance === INSTANCE) unlinkSync(lock)
        } catch {
          // Already gone.
        }
      }
    })
  }
}

/** Claims the first free slot for `base`: `<base>-0`, then `-1`, and so on (spec §9.3). */
export async function claimSlot(
  dir: string,
  base: string,
  options: { maxSlots?: number } = {},
): Promise<SlotLease> {
  await mkdir(dir, { recursive: true })
  const maxSlots = options.maxSlots ?? DEFAULT_MAX_SLOTS
  for (let slot = 0; slot < maxSlots; slot++) {
    const file = join(dir, `${base}-${slot}.lock`)
    let claimed = await createLock(file)
    if (!claimed) {
      const current = await readLock(file)
      // Unreadable content can only be a crash mid-write before atomic creation; treat as stale.
      const stale = current === 'missing' || current === undefined || !isAlive(current.pid)
      if (stale) claimed = await takeOver(file)
    }
    if (claimed) {
      hold(file)
      return {
        slot,
        release: async () => {
          held.delete(file)
          const content = await readLock(file).catch(() => undefined)
          if (typeof content === 'object' && content.instance === INSTANCE) {
            await unlink(file).catch(() => {})
          }
        },
      }
    }
  }
  throw new DyeTapError(
    `Every tap slot for ${base} is held (${maxSlots} slots in ${dir}). Stop other dye-test processes, or run "dye sweep".`,
  )
}

/** True when a live process holds `<name>.lock` (sweep leaves those taps alone). */
export function heldByLiveProcess(dir: string, name: string): boolean {
  try {
    const content = parseLock(readFileSync(join(dir, `${name}.lock`), 'utf8'))
    return content !== undefined && isAlive(content.pid)
  } catch {
    return false
  }
}

/** Removes lock files whose process is dead. Returns their names. */
export async function sweepLocks(dir: string, options: { dryRun: boolean }): Promise<string[]> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const removed: string[] = []
  for (const name of names.filter((n) => n.endsWith('.lock'))) {
    const file = join(dir, name)
    const content = await readLock(file).catch(() => 'missing' as const)
    if (content === 'missing') continue
    if (content !== undefined && isAlive(content.pid)) continue
    if (!options.dryRun) await unlink(file).catch(() => {})
    removed.push(name.slice(0, -'.lock'.length))
  }
  return removed
}
