import { describe, expect, it } from 'vitest'
import {
  parseRunOptions,
  parseVars,
  pool,
  runCommand,
  selectScenarios,
} from '../../../src/cli/commands/run'
import { clearConfigCache } from '../../../src/core/config/load'
import { SessionCache } from '../../../src/core/session'
import type { LoadedScenario } from '../../../src/yaml/load'
import { fakeConnector } from '../../helpers/fake-connector'
import { BASIC_CONFIG, configSource, makeTempDir } from '../../helpers/temp'

const scenario = (name: string, tags: string[] = []): LoadedScenario => ({
  file: `${name}.dye.yaml`,
  name,
  tags,
  vars: {},
  fixtures: [],
  steps: [],
  cleanup: [],
  assert: [],
})

describe('dye run options', () => {
  it('parses --var values as YAML scalars', () => {
    expect(
      parseVars(['qty=2', 'fast=true', 'stage=dev', 'empty=', 'url=http://x/a=b', 'n=007']),
    ).toEqual({
      qty: 2,
      fast: true,
      stage: 'dev',
      empty: '',
      url: 'http://x/a=b',
      n: 7,
    })
    expect(() => parseVars(['oops'])).toThrow('--var "oops" should look like key=value.')
  })

  it('checks reporters, concurrency and trace', () => {
    expect(parseRunOptions({}, {})).toMatchObject({
      concurrency: 4,
      reporters: ['console'],
      trace: 'always',
    })
    expect(
      parseRunOptions({ reporter: ['console,junit', 'json'], trace: 'failures' }, {}),
    ).toMatchObject({
      reporters: ['console', 'junit', 'json'],
      trace: 'failures',
    })
    expect(parseRunOptions({}, { DYE_TRACE: 'failures' }).trace).toBe('failures')
    expect(() => parseRunOptions({ reporter: ['html'] }, {})).toThrow(
      '--reporter "html" isn\'t one of',
    )
    expect(() => parseRunOptions({ concurrency: '0' }, {})).toThrow('--concurrency must be')
    expect(() => parseRunOptions({ trace: 'never' }, {})).toThrow('--trace is always or failures')
  })

  it('selects by every tag and by name', () => {
    const all = [
      scenario('Order ships', ['smoke', 'orders']),
      scenario('stock', ['orders']),
      scenario('other'),
    ]
    expect(selectScenarios(all, { tags: ['orders'] }).map((s) => s.name)).toEqual([
      'Order ships',
      'stock',
    ])
    expect(selectScenarios(all, { tags: ['orders', 'smoke'] }).map((s) => s.name)).toEqual([
      'Order ships',
    ])
    expect(selectScenarios(all, { tags: [], grep: 'ORDER' }).map((s) => s.name)).toEqual([
      'Order ships',
    ])
  })

  it('runs a pool of scenarios, and stops starting new ones when told', async () => {
    let running = 0
    let most = 0
    const done = await pool(
      [1, 2, 3, 4, 5],
      2,
      async (n) => {
        running++
        most = Math.max(most, running)
        await new Promise((resolve) => setTimeout(resolve, 5))
        running--
        return n
      },
      () => false,
    )
    expect(done.sort()).toEqual([1, 2, 3, 4, 5])
    expect(most).toBe(2)

    // Results keep the items' order, even when later items finish first.
    const ordered = await pool(
      [30, 1, 15],
      3,
      async (ms) => {
        await new Promise((resolve) => setTimeout(resolve, ms))
        return ms
      },
      () => false,
    )
    expect(ordered).toEqual([30, 1, 15])

    const started: number[] = []
    let failed = false
    await pool(
      [1, 2, 3, 4],
      1,
      async (n) => {
        started.push(n)
        if (n === 2) failed = true
      },
      () => failed,
    )
    expect(started).toEqual([1, 2])
  })
})

describe('dye run before connecting', () => {
  /** Runs `dye run` in a temp project with a fake connector; returns what it printed. */
  async function dyeRun(files: Record<string, string>, options: { grep?: string } = {}) {
    clearConfigCache()
    const dir = await makeTempDir()
    try {
      const config = await dir.write('dye.config.ts', configSource(BASIC_CONFIG))
      for (const [name, content] of Object.entries(files)) await dir.write(name, content)
      const connector = fakeConnector()
      const out: string[] = []
      const err: string[] = []
      let code = 0
      await runCommand(
        [],
        options,
        new SessionCache(connector),
        { out: (t) => out.push(t), err: (t) => err.push(t), setExitCode: (c) => (code = c) },
        { config },
        {
          sweep: { tapAdapters: [], replayer: () => async () => {} },
          signal: new AbortController().signal,
          env: {},
          cwd: dir.path,
        },
      )
      return { out, err: err.join('\n'), code, connected: connector.connect.mock.calls.length }
    } finally {
      await dir.remove()
    }
  }

  it('reports an invalid scenario with exit 2, without signing in or calling AWS', async () => {
    const result = await dyeRun({
      'good.dye.yaml': 'name: good\nsteps:\n  - sleep: 1s\n',
      'bad.dye.yaml': 'name: bad\nsteps:\n  - sleep: soon\n',
    })
    expect(result.code).toBe(2)
    expect(result.err).toContain("some scenarios aren't valid, so none were run")
    expect(result.err).toMatch(/bad\.dye\.yaml:3:12: steps\[0\]\.sleep/)
    expect(result.connected).toBe(0)
    expect(result.out).toEqual([])
  })

  it('exits 2 without connecting when no scenario matches the filters', async () => {
    const result = await dyeRun(
      { 'good.dye.yaml': 'name: good\nsteps:\n  - sleep: 1s\n' },
      { grep: 'nothing like this' },
    )
    expect(result.code).toBe(2)
    expect(result.err).toBe('dye: none of the 1 scenarios match the filters.')
    expect(result.connected).toBe(0)
  })
})
