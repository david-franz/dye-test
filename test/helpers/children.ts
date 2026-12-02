// Child processes for integration tests: the CLI, child scripts, a nested Vitest. Each is started
// in its own process group and recorded, so `killChildren` (run after every test, see
// test/integration/kill-children.ts) can stop it and anything it started. Without that, a test
// that times out leaves its children running, still talking to LocalStack.

import {
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio,
  spawn,
} from 'node:child_process'

const running = new Set<ChildProcessWithoutNullStreams>()

export function spawnChild(
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio = {},
): ChildProcessWithoutNullStreams {
  const child = spawn(command, args, { ...options, detached: true })
  running.add(child)
  child.on('exit', () => running.delete(child))
  return child
}

/** Kills every recorded child that is still running, with its process group. */
export function killChildren(): void {
  for (const child of running) {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
  running.clear()
}
