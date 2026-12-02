import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { validate } from '../../../src/cli/commands/validate'
import { clearConfigCache } from '../../../src/core/config/load'
import {
  BASIC_CONFIG,
  configSource,
  makeTempDir,
  repoModule,
  type TempDir,
} from '../../helpers/temp'

let dir: TempDir
beforeEach(async () => {
  dir = await makeTempDir()
  clearConfigCache()
})
afterEach(async () => {
  await dir.remove()
})

function io() {
  const out: string[] = []
  const err: string[] = []
  let code = 0
  return {
    out,
    err,
    get code() {
      return code
    },
    io: {
      out: (t: string) => out.push(t),
      err: (t: string) => err.push(t),
      setExitCode: (c: number) => {
        code = c
      },
    },
  }
}

const GOOD = 'name: good\nsteps:\n  - sleep: 1s\n'
const BAD = 'name: bad\nsteps:\n  - sleep: soon\n'

describe('dye validate', () => {
  it('passes valid scenarios, with no config and no credentials', async () => {
    await dir.write('e2e/a.dye.yaml', GOOD)
    await dir.write('e2e/b.dye.yaml', GOOD)
    await dir.write('node_modules/pkg/x.dye.yaml', BAD)
    const out = io()
    await validate([], out.io, {}, dir.path)
    expect(out.out).toEqual(['2 scenarios valid.'])
    expect(out.code).toBe(0)
  })

  it('lists every problem with its position, and exits 2', async () => {
    await dir.write('a.dye.yaml', GOOD)
    const bad = await dir.write('b.dye.yaml', BAD)
    const out = io()
    await validate([], out.io, {}, dir.path)
    expect(out.out[0]).toBe(
      `  ${bad}:3:12: steps[0].sleep: must be a duration like 500ms, 10s, 2m or 1m30s`,
    )
    expect(out.out[1]).toBe('1 scenario of 2 with problems.')
    expect(out.code).toBe(2)
  })

  it('takes EventBridge puts with source and detailType, and buses and queues as checkpoints', async () => {
    const good = await dir.write(
      'bus.dye.yaml',
      [
        'name: bus',
        'steps:',
        '  - put: eventbridge://orders-bus',
        '    source: orders.service',
        '    detailType: OrderPlaced',
        '    body: { orderId: order-1 }',
        '',
      ].join('\n'),
    )
    const out = io()
    await validate([good], out.io, {}, dir.path)
    expect(out.out).toEqual(['1 scenario valid.'])

    const bad = await dir.write(
      'bad-bus.dye.yaml',
      [
        'name: bad bus',
        'steps:',
        '  - put: eventbridge://orders-bus',
        '    subject: nope',
        '  - reach: eventbridge://orders-bus',
        '    logs: /aws/lambda/fulfil',
        '  - reach: sqs://reservations',
        '    filter: dye-prefix',
        '',
      ].join('\n'),
    )
    const problems = io()
    await validate([bad], problems.io, {}, dir.path)
    expect(problems.code).toBe(2)
    const text = problems.out.join('\n')
    expect(text).toContain("eventbridge:// puts don't take subject")
    expect(text).toContain("sqs:// checkpoints don't take filter")
    // Buses and queues are checkpoints, seen through their consumers' logs.
    expect(text).not.toContain('steps[1]')
  })

  it("uses the config's scenarios globs, and checks flow names against its flows", async () => {
    await dir.write(
      'flows.ts',
      `import { defineFlow } from ${repoModule('src/index')}
import { sns } from ${repoModule('src/aws/index')}
export const orders = defineFlow('orders', { sources: { events: sns.topic('events') } })
`,
    )
    await dir.write(
      'dye.config.ts',
      configSource({ ...BASIC_CONFIG, scenarios: ['tests/*.dye.yaml'], flows: ['flows.ts'] }),
    )
    await dir.write('ignored.dye.yaml', BAD)
    await dir.write(
      'tests/flow.dye.yaml',
      'name: f\nflow: orders\nsteps:\n  - put: evnets\n    body: {}\n',
    )
    const out = io()
    await validate([], out.io, {}, dir.path)
    expect(out.out[0]).toMatch(
      /flow\.dye\.yaml:4:5: steps\[0\]\.put: "evnets" isn't a source in flow "orders"\. Sources: events$/,
    )
    expect(out.code).toBe(2)
  })

  it('takes files, directories and globs, and says when nothing matches', async () => {
    await dir.write('one/a.dye.yaml', GOOD)
    await dir.write('two/b.dye.yaml', GOOD)
    const out = io()
    await validate(['one', `${dir.path}/two/b.dye.yaml`], out.io, {}, dir.path)
    expect(out.out).toEqual(['2 scenarios valid.'])
    const none = io()
    await validate(['missing/*.dye.yaml'], none.io, {}, dir.path)
    expect(none.err).toEqual(['dye: no scenarios match missing/*.dye.yaml'])
    expect(none.code).toBe(2)
  })
})
