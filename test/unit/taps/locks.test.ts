import { spawnSync } from 'node:child_process'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { claimSlot, heldByLiveProcess, isAlive, sweepLocks } from '../../../src/core/taps/locks'
import { cacheDir, hash8, hostTag } from '../../../src/core/taps/paths'
import { makeTempDir, type TempDir } from '../../helpers/temp'

/** The pid of a process that has exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'])
  return Number(child.stdout.toString())
}

let dir: TempDir
beforeEach(async () => {
  dir = await makeTempDir()
})
afterEach(async () => {
  await dir.remove()
})

describe('slot locks', () => {
  it('claims the first free slot, and frees it on release', async () => {
    const a = await claimSlot(dir.path, 'dyetest-me-abc123-11111111')
    const b = await claimSlot(dir.path, 'dyetest-me-abc123-11111111')
    expect([a.slot, b.slot]).toEqual([0, 1])
    const content = JSON.parse(
      await readFile(join(dir.path, 'dyetest-me-abc123-11111111-0.lock'), 'utf8'),
    )
    expect(content.pid).toBe(process.pid)
    await a.release()
    expect((await claimSlot(dir.path, 'dyetest-me-abc123-11111111')).slot).toBe(0)
    expect(heldByLiveProcess(dir.path, 'dyetest-me-abc123-11111111-1')).toBe(true)
  })

  it("takes over a dead process's lock", async () => {
    const pid = deadPid()
    expect(isAlive(pid)).toBe(false)
    await writeFile(join(dir.path, 'base-0.lock'), JSON.stringify({ pid, instance: 'x', at: 0 }))
    expect(heldByLiveProcess(dir.path, 'base-0')).toBe(false)
    expect((await claimSlot(dir.path, 'base')).slot).toBe(0)
  })

  it('gives racing claimers a slot each, even over a stale lock', async () => {
    const pid = deadPid()
    await writeFile(join(dir.path, 'race-0.lock'), JSON.stringify({ pid, instance: 'x', at: 0 }))
    const leases = await Promise.all(Array.from({ length: 6 }, () => claimSlot(dir.path, 'race')))
    expect(leases.map((l) => l.slot).sort()).toEqual([0, 1, 2, 3, 4, 5])
    const names = (await readdir(dir.path)).filter((n) => n.endsWith('.lock'))
    expect(names).toHaveLength(6)
  })

  it('sweeps only the locks of dead processes', async () => {
    await claimSlot(dir.path, 'live')
    await writeFile(
      join(dir.path, 'dead-0.lock'),
      JSON.stringify({ pid: deadPid(), instance: 'x', at: 0 }),
    )
    expect(await sweepLocks(dir.path, { dryRun: true })).toEqual(['dead-0'])
    expect(await sweepLocks(dir.path, { dryRun: false })).toEqual(['dead-0'])
    expect((await readdir(dir.path)).sort()).toEqual(['live-0.lock'])
  })
})

describe('paths', () => {
  it('uses the OS cache directory, unless DYE_CACHE_DIR is set', () => {
    expect(cacheDir({ HOME: '/home/me' }, 'darwin')).toBe('/home/me/Library/Caches/dye-test')
    expect(cacheDir({ HOME: '/home/me' }, 'linux')).toBe('/home/me/.cache/dye-test')
    expect(cacheDir({ HOME: '/home/me', XDG_CACHE_HOME: '/c' }, 'linux')).toBe('/c/dye-test')
    expect(cacheDir({ DYE_CACHE_DIR: '/tmp/x' }, 'linux')).toBe('/tmp/x')
    // Each platform's own separators, whatever machine the test runs on.
    expect(cacheDir({ LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }, 'win32')).toBe(
      'C:\\Users\\me\\AppData\\Local\\dye-test\\Cache',
    )
    expect(cacheDir({ USERPROFILE: 'C:\\Users\\me' }, 'win32')).toBe(
      'C:\\Users\\me\\AppData\\Local\\dye-test\\Cache',
    )
  })

  it('tags hosts with 6 stable base36 characters', () => {
    expect(hostTag('build-01')).toMatch(/^[0-9a-z]{6}$/)
    expect(hostTag('build-01')).toBe(hostTag('BUILD-01'))
    expect(hostTag('build-01')).not.toBe(hostTag('build-02'))
    expect(hash8('arn:aws:sns:us-east-1:1:t|none')).toMatch(/^[0-9a-f]{8}$/)
  })
})
