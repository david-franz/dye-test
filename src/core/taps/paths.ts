import { createHash } from 'node:crypto'
import { homedir, hostname } from 'node:os'
import { join, posix, win32 } from 'node:path'

/**
 * dye-test's machine-wide cache directory, which holds tap lock files (spec §4.1, §9.3).
 * `DYE_CACHE_DIR` overrides it.
 */
export function cacheDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (env.DYE_CACHE_DIR) return env.DYE_CACHE_DIR
  const home = env.HOME || env.USERPROFILE || homedir()
  if (platform === 'darwin') return posix.join(home, 'Library', 'Caches', 'dye-test')
  if (platform === 'win32') {
    return win32.join(env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local'), 'dye-test', 'Cache')
  }
  return posix.join(env.XDG_CACHE_HOME || posix.join(home, '.cache'), 'dye-test')
}

export function locksDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(cacheDir(env), 'locks')
}

/** The first 6 base36 characters of a hash of the hostname (spec §6). */
export function hostTag(name: string = hostname()): string {
  const digest = createHash('sha256').update(name.toLowerCase()).digest()
  return BigInt(`0x${digest.subarray(0, 8).toString('hex')}`)
    .toString(36)
    .padStart(6, '0')
    .slice(0, 6)
}

/** Eight hex characters of a SHA-256 hash, for tap resource names. */
export function hash8(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 8)
}
