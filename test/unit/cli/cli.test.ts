import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Spawn } from '../../../src/cli/commands/login'
import { exitCodeFor } from '../../../src/cli/io'
import { createProgram } from '../../../src/cli/program'
import { clearConfigCache } from '../../../src/core/config/load'
import {
  DyeAuthError,
  DyeConfigError,
  DyeGuardError,
  DyeNotReadyError,
} from '../../../src/core/errors'
import { fakeConnector } from '../../helpers/fake-connector'
import { BASIC_CONFIG, configSource, makeTempDir, type TempDir } from '../../helpers/temp'

let dir: TempDir
let file: string

function cli(options: Parameters<typeof fakeConnector>[0] = {}, spawn?: Spawn) {
  const io = { out: [] as string[], err: [] as string[], code: 0 }
  const connector = fakeConnector(options)
  const program = createProgram({
    connector,
    io: {
      out: (t) => io.out.push(t),
      err: (t) => io.err.push(t),
      setExitCode: (c) => {
        io.code = c
      },
    },
    ...(spawn ? { spawn } : {}),
  }).exitOverride()
  const run = (...args: string[]) => program.parseAsync(['node', 'dye', ...args, '--config', file])
  return { io, run, connector }
}

/** A stand-in for child_process.spawn that records the call and exits as told. */
function fakeSpawn(outcome: { exitCode?: number; error?: NodeJS.ErrnoException }) {
  const calls: { command: string; args: string[] }[] = []
  const spawn: Spawn = (command, args) => {
    calls.push({ command, args })
    const child = new EventEmitter()
    setImmediate(() => {
      if (outcome.error) child.emit('error', outcome.error)
      else child.emit('exit', outcome.exitCode ?? 0)
    })
    return child as never
  }
  return { spawn, calls }
}

beforeEach(async () => {
  dir = await makeTempDir()
  clearConfigCache()
  file = await dir.write('dye.config.ts', configSource(BASIC_CONFIG))
  vi.stubEnv('DYE_ENV', '')
  vi.stubEnv('DYE_PROFILE', '')
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await dir.remove()
})

describe('dye env', () => {
  it('prints the banner for the current environment', async () => {
    const { io, run } = cli()
    await run('env')
    expect(io.out).toEqual([
      'dye  env=local  account=000000000000  role=Developer  via=localstack  region=us-east-1',
    ])
    expect(io.code).toBe(0)
  })

  it('accepts --env before or after the command', async () => {
    const before = cli()
    await before.run('--env', 'dev', 'env')
    expect(before.io.out[0]).toContain('env=dev  account=111111111111')
    const after = cli()
    await after.run('env', '--env', 'dev')
    expect(after.io.out[0]).toContain('env=dev')
  })

  it('reports failures with the right exit code', async () => {
    const { io, run } = cli({
      fail: new DyeAuthError('AWS SSO session for profile "acme-dev" has expired'),
    })
    await run('env')
    expect(io.err).toEqual(['dye: AWS SSO session for profile "acme-dev" has expired'])
    expect(io.code).toBe(3)
  })

  it('remembers the default environment with env use', async () => {
    const { io, run } = cli()
    await run('env', 'use', 'dev')
    expect(io.out).toEqual(['Default environment is now "dev" (saved in .dye/state.json).'])
    expect(JSON.parse(await readFile(join(dir.path, '.dye', 'state.json'), 'utf8'))).toEqual({
      environment: 'dev',
    })

    clearConfigCache()
    const next = cli()
    await next.run('env')
    expect(next.io.out[0]).toContain('env=dev')
  })

  it('refuses unknown environments', async () => {
    const { io, run } = cli()
    await run('env', 'use', 'prod')
    expect(io.err[0]).toContain(
      'Environment "prod" isn\'t in the config. Environments: local, dev.',
    )
    expect(io.code).toBe(2)
  })
})

describe('dye login', () => {
  it('runs aws sso login for the environment profile', async () => {
    const { spawn, calls } = fakeSpawn({ exitCode: 0 })
    const { io, run } = cli({ profile: 'acme-dev' }, spawn)
    await run('login', 'dev')
    expect(calls).toEqual([{ command: 'aws', args: ['sso', 'login', '--profile', 'acme-dev'] }])
    expect(io.out).toEqual(['Signing in to environment "dev" with profile:acme-dev (detected)…'])
    expect(io.code).toBe(0)
  })

  it('passes on a failing exit code', async () => {
    const { spawn } = fakeSpawn({ exitCode: 255 })
    const { io, run } = cli({}, spawn)
    await run('login', 'dev')
    expect(io.code).toBe(255)
  })

  it('explains when the AWS CLI is missing', async () => {
    const error = Object.assign(new Error('spawn aws ENOENT'), { code: 'ENOENT' })
    const { spawn } = fakeSpawn({ error })
    const { io, run } = cli({}, spawn)
    await run('login', 'dev')
    expect(io.err[0]).toContain('"dye login" needs AWS CLI v2')
    expect(io.code).toBe(2)
  })

  it('has nothing to do for LocalStack or non-SSO profiles', async () => {
    const { spawn, calls } = fakeSpawn({})
    const local = cli({}, spawn)
    await local.run('login', 'local')
    expect(local.io.out[0]).toBe(
      'Environment "local" uses LocalStack, so there\'s nothing to sign in to.',
    )
    const notSso = cli({ sso: false, profile: 'static-keys' }, spawn)
    await notSso.run('login', 'dev')
    expect(notSso.io.out[0]).toContain('Profile "static-keys" doesn\'t use IAM Identity Center')
    expect(calls).toHaveLength(0)
  })
})

describe('exit codes', () => {
  it('maps error kinds to the codes in spec §13.6', () => {
    expect(exitCodeFor(new DyeConfigError('x'))).toBe(2)
    expect(exitCodeFor(new DyeAuthError('x'))).toBe(3)
    expect(exitCodeFor(new DyeGuardError('x'))).toBe(3)
    expect(exitCodeFor(new DyeNotReadyError('x'))).toBe(4)
    expect(exitCodeFor(new Error('x'))).toBe(1)
  })
})
