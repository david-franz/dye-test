import {
  CloudWatchLogsClient,
  type FilteredLogEvent,
  FilterLogEventsCommand,
  type FilterLogEventsCommandInput,
} from '@aws-sdk/client-cloudwatch-logs'
import { mockClient } from 'aws-sdk-client-mock'
import { afterEach, describe, expect, it } from 'vitest'
import { logsAdapter } from '../../../src/aws/logs'
import { filterPattern, PATTERN_MAX, parseLogLine } from '../../../src/aws/logs/parse'
import { logsTapAdapter, OVERLAP_MS, toObservation } from '../../../src/aws/logs/tap'
import type { AdapterContext, Resolved } from '../../../src/core/adapters'
import { DyeGuardError } from '../../../src/core/errors'
import type { TapHandle, TapHostContext, TapObservation } from '../../../src/core/taps/types'
import { FakeClock } from '../../helpers/fake-clock'
import { hostContext } from '../../helpers/fake-tap'

const DYE = 'dye-01jy3k8q9x4m2b7c5d6e8f9g0h'
const OTHER = 'dye-01jy3k8q9x4m2b7c5d6e8f9zzz'
const GROUP = '/aws/lambda/reserve-stock'

const logs = mockClient(CloudWatchLogsClient)
const open: TapHandle[] = []
afterEach(async () => {
  for (const tap of open.splice(0)) await tap.release()
  logs.reset()
})

const group: Resolved = {
  service: 'logs',
  name: GROUP,
  target: GROUP,
  arn: `arn:aws:logs:us-east-1:111111111111:log-group:${GROUP}`,
  account: '111111111111',
  region: 'us-east-1',
  fifo: false,
}

/** A context whose window starts 5 s before the clock's start, as for a run starting then. */
function context(clock: FakeClock): TapHostContext {
  const since = clock.now() - 5_000
  return {
    ...hostContext(clock),
    since: () => since,
    claim: async () => ({ slot: 0, release: async () => {} }),
  }
}

const event = (id: string, at: number, message: string): FilteredLogEvent => ({
  eventId: id,
  timestamp: at,
  ingestionTime: at + 100,
  logStreamName: '2026/12/02/[$LATEST]abc',
  message,
})

/** FilterLogEvents answers from `lines`, as AWS would: by start time and the quoted terms. */
function serve(lines: FilteredLogEvent[], pages?: (input: FilterLogEventsCommandInput) => object) {
  const calls: FilterLogEventsCommandInput[] = []
  logs.on(FilterLogEventsCommand).callsFake(async (input: FilterLogEventsCommandInput) => {
    calls.push(input)
    if (pages) return pages(input)
    const terms = [...(input.filterPattern ?? '').matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? '')
    return {
      events: lines.filter(
        (line) =>
          (line.timestamp ?? 0) >= (input.startTime ?? 0) &&
          (terms.length === 0 || terms.some((term) => line.message?.includes(term))),
      ),
    }
  })
  return calls
}

async function openTap(clock: FakeClock) {
  const seen: TapObservation[] = []
  const tap = await logsTapAdapter.open(context(clock), group, {}, (o) => seen.push(o))
  open.push(tap)
  await clock.advance(0)
  return { tap, seen }
}

describe('log lines', () => {
  it('are the JSON they hold, or their text, without Lambda’s prefix', () => {
    expect(parseLogLine('{"level":"INFO","orderId":"x"}\n')).toEqual({
      level: 'INFO',
      orderId: 'x',
    })
    expect(parseLogLine(`2026-12-02T00:00:00.000Z\treq-1\tINFO\t{"orderId":"${DYE}"}`)).toEqual({
      orderId: DYE,
    })
    expect(parseLogLine(`2026-12-02T00:00:00.000Z\treq-1\tINFO\tgot order ${DYE}`)).toBe(
      `got order ${DYE}`,
    )
    expect(parseLogLine('START RequestId: abc Version: $LATEST')).toBe(
      'START RequestId: abc Version: $LATEST',
    )
    expect(parseLogLine('{ not json')).toBe('{ not json')
  })

  it('become observations with the log event’s own time', () => {
    const observation = toObservation(GROUP, event('e1', 1_000, `{"orderId":"${DYE}"}`), 2_000)
    expect(observation).toMatchObject({
      key: `${GROUP}|e1`,
      body: { orderId: DYE },
      attributes: {},
      meta: { logGroup: GROUP, logStream: '2026/12/02/[$LATEST]abc', eventId: 'e1' },
      at: { ms: 1_000, clock: 'aws', precisionMs: 1, source: 'log event timestamp' },
      observedAt: 2_000,
      raw: { message: `{"orderId":"${DYE}"}`, ingestionTime: 1_100 },
    })
  })

  it('are asked for by the values runs wait for, as quoted terms', () => {
    expect(filterPattern([])).toBeUndefined()
    expect(filterPattern([DYE])).toBe(`"${DYE}"`)
    expect(filterPattern([DYE, OTHER])).toBe(`?"${DYE}" ?"${OTHER}"`)
    // Only an optimisation: anything awkward means every line, checked by the host.
    expect(filterPattern(['say "hi"'])).toBeUndefined()
    expect(filterPattern(Array.from({ length: 60 }, () => DYE))?.length ?? 0).toBe(0)
    expect(PATTERN_MAX).toBe(1024)
  })
})

describe('the logs tap', () => {
  it('reads from the window, then looks back for a value a run starts waiting for', async () => {
    const clock = new FakeClock()
    const start = clock.now()
    const calls = serve([
      event('e1', start - 2_000, `first ${DYE}`),
      event('e2', start - 1_000, 'unrelated'),
    ])
    const { tap, seen } = await openTap(clock)
    // The first read covers the window and takes every line: nothing is watched yet.
    expect(calls[0]).toEqual({ logGroupName: GROUP, startTime: start - 5_000 })
    expect(seen.map((o) => o.meta.eventId)).toEqual(['e1', 'e2'])
    expect(tap.coversFrom()).toBe(start - 5_000)

    tap.watch?.([DYE])
    await clock.advance(0)
    // At once, a look-back over the window for the new value, then a poll filtered to it.
    expect(calls[1]).toEqual({
      logGroupName: GROUP,
      startTime: start - 5_000,
      filterPattern: `"${DYE}"`,
    })
    expect(calls[2]?.filterPattern).toBe(`"${DYE}"`)
    // Lines it already has aren't passed on again.
    expect(seen).toHaveLength(2)
    expect(tap.stats()).toMatchObject({ received: 2, errors: 0 })
  })

  it('overlaps each poll with the last, for late lines, without repeating any', async () => {
    const clock = new FakeClock()
    const start = clock.now()
    const lines = [event('e1', start - 1_000, DYE)]
    const calls = serve(lines)
    const { seen } = await openTap(clock)
    await clock.advance(70_000)
    // A line that arrived late, stamped before the last poll ended.
    lines.push(event('e2', start + 60_000, DYE))
    await clock.advance(2_000)
    const last = calls.at(-1)
    expect(last?.startTime).toBe(start + 70_000 - OVERLAP_MS)
    expect(seen.map((o) => o.meta.eventId)).toEqual(['e1', 'e2'])
  })

  it('reads at most five pages a poll, and carries on from where it stopped', async () => {
    const clock = new FakeClock()
    const start = clock.now()
    let page = 0
    const calls = serve([], (input) => {
      page++
      if (input.nextToken === undefined && page > 6) return { events: [] }
      return {
        events: [event(`p${page}`, start - 4_000 + page, DYE)],
        nextToken: `t${page}`,
      }
    })
    const { seen } = await openTap(clock)
    expect(calls).toHaveLength(5)
    expect(seen).toHaveLength(5)
    await clock.advance(2_000)
    // No overlap while behind: straight on from the last line read.
    expect(calls[5]).toMatchObject({ startTime: start - 4_000 + 5 })
    expect(calls[5]?.nextToken).toBeUndefined()
  })

  it('backs off when throttled, counts it, and carries on', async () => {
    const clock = new FakeClock()
    let n = 0
    logs.on(FilterLogEventsCommand).callsFake(async () => {
      n++
      if (n === 1) {
        throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' })
      }
      return { events: [event('e1', clock.now(), DYE)] }
    })
    const { tap, seen } = await openTap(clock)
    expect(tap.stats().throttles).toBe(1)
    expect(seen).toHaveLength(0)
    await clock.advance(3_999)
    expect(n).toBe(1)
    await clock.advance(1)
    expect(seen).toHaveLength(1)
  })

  it('reads nothing while paused, and goes on from where it was when resumed', async () => {
    const clock = new FakeClock()
    const calls = serve([])
    const { tap } = await openTap(clock)
    tap.pause()
    await clock.advance(20_000)
    expect(calls).toHaveLength(1)
    tap.resume()
    await clock.advance(0)
    expect(calls).toHaveLength(2)
  })
})

describe('resolving a log group', () => {
  const ctx = (): AdapterContext => ({
    ...hostContext(new FakeClock()),
    guard: { assertArn: () => {} },
  })

  it('takes names, and ARNs with or without the trailing :*', async () => {
    expect(await logsAdapter.resolve(ctx(), GROUP)).toMatchObject({
      name: GROUP,
      target: GROUP,
      arn: `arn:aws:logs:us-east-1:111111111111:log-group:${GROUP}`,
    })
    expect(
      await logsAdapter.resolve(ctx(), `arn:aws:logs:us-east-1:111111111111:log-group:${GROUP}:*`),
    ).toMatchObject({ name: GROUP, target: GROUP })
    // Another account's group is read by its ARN.
    const other = `arn:aws:logs:us-east-1:222222222222:log-group:${GROUP}`
    expect(await logsAdapter.resolve(ctx(), `${other}:*`)).toMatchObject({
      name: GROUP,
      target: other,
      account: '222222222222',
    })
    const refused = {
      ...ctx(),
      guard: {
        assertArn: () => {
          throw new DyeGuardError('not allowed')
        },
      },
    }
    await expect(logsAdapter.resolve(refused, other)).rejects.toThrow('not allowed')
  })
})
