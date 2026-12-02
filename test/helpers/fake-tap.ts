import {
  type CheckpointOptions,
  type CheckpointRef,
  defineRef,
  type KeyValue,
} from '../../src/core/adapters'
import { createLogger } from '../../src/core/log'
import { type HostContextBase, TapHost } from '../../src/core/taps/host'
import type {
  TapAdapter,
  TapHandle,
  TapHint,
  TapObservation,
  TapStats,
} from '../../src/core/taps/types'
import type { FakeClock } from './fake-clock'

export const ACCOUNT = '111111111111'

/** What a fake tap adapter's handles get. */
export function hostContext(clock: FakeClock): HostContextBase {
  return {
    environment: { name: 'dev', region: 'us-east-1', accountId: ACCOUNT, localstack: false },
    vars: {},
    awsConfig: {},
    account: ACCOUNT,
    partition: 'aws',
    guard: { assertArn: () => {} },
    log: createLogger('silent'),
    clock,
    owner: 'tester',
    hostTag: 'abc123',
    createTaps: true,
    warmupMs: 10_000,
    pollIntervalMs: 2_000,
    logsPollIntervalMs: 2_000,
    heartbeatMs: 300_000,
    leadMs: 5_000,
  }
}

export function fakeHost(clock: FakeClock, limits?: { maxCount?: number; maxAgeMs?: number }) {
  return new TapHost({
    context: hostContext(clock),
    claim: async () => ({ slot: 0, release: async () => {} }),
    clock,
    ...(limits ? { limits } : {}),
  })
}

/**
 * A tap on an in-memory topic. `publish` pushes an observation now; `later` does it after a delay
 * on the fake clock, so tests can deliver while a run is waiting.
 */
export function fakeTap(
  clock: FakeClock,
  options: { service?: string; createdAt?: number; coversFrom?: number; failOpen?: Error } = {},
) {
  const service = options.service ?? 'sns'
  const sinks: ((o: TapObservation) => void)[] = []
  const calls = {
    open: 0,
    include: [] as TapHint[],
    watched: [] as string[][],
    paused: 0,
    resumed: 0,
    released: 0,
  }
  const stats: TapStats = { received: 0, throttles: 0, errors: 0 }
  let coversFrom = options.coversFrom ?? clock.now() - 60_000
  let count = 0

  const handle: TapHandle = {
    createdAt: options.createdAt ?? clock.now() - 3_600_000,
    coversFrom: () => coversFrom,
    async include(hint) {
      calls.include.push(hint)
    },
    watch(values) {
      calls.watched.push([...values])
    },
    pause() {
      calls.paused++
    },
    resume() {
      calls.resumed++
    },
    stats: () => ({ ...stats }),
    async release() {
      calls.released++
    },
  }
  const adapter: TapAdapter = {
    service,
    scheme: service,
    async resolve(ctx, name) {
      return {
        service,
        name,
        target: name,
        arn: `arn:aws:${service}:us-east-1:${ctx.account}:${name}`,
        account: ctx.account,
        region: 'us-east-1',
        fifo: false,
      }
    },
    identity: (target, opts) => `${target.target}|${opts.filter ?? 'none'}`,
    async open(_ctx, _target, _opts, sink) {
      calls.open++
      if (options.failOpen) throw options.failOpen
      sinks.push(sink)
      return handle
    },
  }

  const publish = (
    body: unknown,
    extra: {
      key?: string
      attributes?: Record<string, string>
      atMs?: number
      meta?: Record<string, unknown>
    } = {},
  ): TapObservation => {
    const key = extra.key ?? `m${++count}`
    const observation: TapObservation = {
      key,
      body,
      attributes: extra.attributes ?? {},
      meta: { messageId: key, ...extra.meta },
      at: { ms: extra.atMs ?? clock.now(), clock: 'aws', precisionMs: 1, source: 'fake Timestamp' },
      observedAt: clock.now(),
      raw: body,
    }
    stats.received++
    for (const sink of sinks) sink(observation)
    return observation
  }
  const later = (ms: number, body: unknown, extra?: Parameters<typeof publish>[1]) => {
    void clock.sleep(ms).then(() => publish(body, extra))
  }
  return {
    adapter,
    handle,
    calls,
    stats,
    publish,
    later,
    setCoversFrom: (ms: number) => {
      coversFrom = ms
    },
  }
}

/** A tap checkpoint ref on a fake tap adapter. */
export function tapRef(
  adapter: TapAdapter,
  name: string,
  correlate = '$.body.orderId',
  options: CheckpointOptions & {
    partitionKey?: KeyValue<string>
    filter?: 'none' | 'dye-prefix'
  } = {},
): CheckpointRef {
  return defineRef({
    service: adapter.service,
    name,
    adapter,
    checkpoint: { kind: 'tap' as const, adapter, correlate, options },
  })
}
