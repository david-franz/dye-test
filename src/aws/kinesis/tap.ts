import {
  type _Record,
  GetRecordsCommand,
  GetShardIteratorCommand,
  KinesisClient,
  ListShardsCommand,
  type Shard,
} from '@aws-sdk/client-kinesis'
import type { Decode, Resolved } from '../../core/adapters'
import { isArn } from '../../core/arn'
import { DyeTapError, errorSummary } from '../../core/errors'
import type {
  TapAdapter,
  TapHandle,
  TapHint,
  TapHostContext,
  TapObservation,
  TapStats,
} from '../../core/taps/types'
import { clientFor } from '../clients'
import { decodeBody } from '../encode'
import { explainAwsError } from '../resources'
import { shardsFor } from './hash'
import { kinesisAdapter } from './index'

const MAX_BACKOFF_MS = 30_000
const RECORDS_PER_READ = 1_000

function kinesisClient(ctx: Pick<TapHostContext, 'awsConfig' | 'account' | 'log'>): KinesisClient {
  return clientFor(ctx, 'kinesis', (config) => new KinesisClient(config))
}

function streamParams(target: Resolved): { StreamName: string } | { StreamARN: string } {
  return isArn(target.target) ? { StreamARN: target.target } : { StreamName: target.target }
}

const errorName = (error: unknown) => (error as { name?: string })?.name ?? ''

/** A Kinesis record as an observation. JSON-safe: the data is kept as base64 in `raw`. */
export function toObservation(
  record: _Record,
  shardId: string,
  stream: string,
  decode: Decode | undefined,
  observedAt: number,
): TapObservation {
  const data = record.Data ?? new Uint8Array()
  const base64 = Buffer.from(data).toString('base64')
  const decoded = decodeBody(data, decode)
  const arrived = record.ApproximateArrivalTimestamp?.getTime() ?? observedAt
  return {
    key: `${shardId}:${record.SequenceNumber}`,
    body: 'body' in decoded ? decoded.body : base64,
    attributes: {},
    meta: {
      stream,
      shardId,
      sequenceNumber: record.SequenceNumber,
      partitionKey: record.PartitionKey,
      ...('problem' in decoded ? { decode: decoded.problem } : {}),
    },
    at: {
      ms: arrived,
      clock: 'aws',
      precisionMs: 1,
      source: 'kinesis ApproximateArrivalTimestamp',
    },
    observedAt,
    raw: {
      sequenceNumber: record.SequenceNumber,
      partitionKey: record.PartitionKey,
      approximateArrivalTimestamp: new Date(arrived).toISOString(),
      data: base64,
    },
  }
}

/**
 * Reads one shard, from a time in the past, with one GetRecords per poll interval (spec §9.4, R7).
 * Throttles back off exponentially; an expired iterator is renewed after the last record read.
 */
class ShardReader {
  readonly startAt: number
  #iterator: string | undefined
  #lastSequence: string | undefined
  #wake: AbortController | undefined
  #done = false

  constructor(
    readonly shardId: string,
    startAt: number,
    private readonly tap: KinesisTap,
  ) {
    this.startAt = startAt
  }

  start(): void {
    void this.#loop()
  }

  stop(): void {
    this.#done = true
    this.#wake?.abort()
  }

  /** Interrupts the poll-interval wait, to pause or stop. */
  interrupt(): void {
    this.#wake?.abort()
  }

  async #sleep(ms: number): Promise<void> {
    const wake = new AbortController()
    this.#wake = wake
    await this.tap.ctx.clock.sleep(ms, wake.signal).catch(() => {})
    if (this.#wake === wake) this.#wake = undefined
  }

  async #loop(): Promise<void> {
    const { ctx } = this.tap
    const client = kinesisClient(ctx)
    let failures = 0
    while (!this.#done) {
      if (this.tap.paused) {
        await this.tap.resumed()
        continue
      }
      try {
        this.#iterator ??= await this.#newIterator(client)
        const out = await client.send(
          new GetRecordsCommand({
            ShardIterator: this.#iterator,
            Limit: RECORDS_PER_READ,
            ...this.tap.streamArn,
          }),
        )
        failures = 0
        const now = ctx.clock.now()
        for (const record of out.Records ?? []) {
          this.#lastSequence = record.SequenceNumber
          this.tap.ingest(toObservation(record, this.shardId, this.tap.name, this.tap.decode, now))
        }
        this.#iterator = out.NextShardIterator
        if (!this.#iterator) {
          // The shard closed (resharding): its children carry on (spec §9.4).
          this.#done = true
          await this.tap.closed(this.shardId)
          return
        }
        await this.#sleep(ctx.pollIntervalMs)
      } catch (error) {
        if (this.#done) return
        const name = errorName(error)
        if (/ExpiredIterator/.test(name)) {
          this.#iterator = undefined
          continue
        }
        failures++
        if (/ProvisionedThroughputExceeded|LimitExceeded/.test(name)) this.tap.throttled()
        else this.tap.failed(error)
        await this.#sleep(Math.min(MAX_BACKOFF_MS, ctx.pollIntervalMs * 2 ** failures))
      }
    }
  }

  async #newIterator(client: KinesisClient): Promise<string | undefined> {
    const out = await client.send(
      new GetShardIteratorCommand({
        ...this.tap.stream,
        ShardId: this.shardId,
        ...(this.#lastSequence
          ? {
              ShardIteratorType: 'AFTER_SEQUENCE_NUMBER',
              StartingSequenceNumber: this.#lastSequence,
            }
          : { ShardIteratorType: 'AT_TIMESTAMP', Timestamp: new Date(this.startAt) }),
      }),
    )
    return out.ShardIterator
  }
}

/** The shard readers for one stream in one tap host. */
class KinesisTap implements TapHandle {
  readonly createdAt: number
  readonly name: string
  readonly stream: { StreamName: string } | { StreamARN: string }
  readonly streamArn: { StreamARN?: string }
  paused = false
  readonly #opened: number
  readonly #readers = new Map<string, ShardReader>()
  readonly #stats: TapStats = { received: 0, throttles: 0, errors: 0 }
  #resume: (() => void)[] = []
  #released = false

  constructor(
    readonly ctx: TapHostContext,
    target: Resolved,
    readonly decode: Decode | undefined,
    private readonly sink: (observation: TapObservation) => void,
  ) {
    this.createdAt = ctx.clock.now()
    this.#opened = ctx.since()
    this.name = target.name
    this.stream = streamParams(target)
    this.streamArn = 'StreamARN' in this.stream ? { StreamARN: this.stream.StreamARN } : {}
  }

  /** The newest reader's start: every reader reads from the window, so this covers the runs. */
  coversFrom(): number {
    const starts = [...this.#readers.values()].map((r) => r.startAt)
    return starts.length > 0 ? Math.max(...starts) : this.#opened
  }

  stats(): TapStats {
    return { ...this.#stats }
  }

  async include(hint: TapHint): Promise<void> {
    const since = this.ctx.since()
    const shards = await this.#listShards(since)
    const wanted = hint === 'all' ? shards : shardsFor(shards, hint.partitionKey)
    if (wanted.length === 0) {
      throw new DyeTapError(
        `No shard of stream ${this.name} holds partition key "${hint === 'all' ? '' : hint.partitionKey}".`,
      )
    }
    for (const shard of wanted) this.#read(shard.ShardId ?? '', since)
  }

  #read(shardId: string, since: number): void {
    if (!shardId || this.#readers.has(shardId) || this.#released) return
    const reader = new ShardReader(shardId, since, this)
    this.#readers.set(shardId, reader)
    reader.start()
  }

  async #listShards(since: number): Promise<Shard[]> {
    const client = kinesisClient(this.ctx)
    const shards: Shard[] = []
    let token: string | undefined
    try {
      do {
        const out = await client.send(
          new ListShardsCommand(
            token
              ? { NextToken: token }
              : {
                  ...this.stream,
                  ShardFilter: { Type: 'FROM_TIMESTAMP', Timestamp: new Date(since) },
                },
          ),
        )
        shards.push(...(out.Shards ?? []))
        token = out.NextToken
      } while (token)
    } catch (error) {
      throw explainAwsError(error, {
        action: 'kinesis:ListShards',
        resource: `Stream ${this.name}`,
      })
    }
    return shards
  }

  ingest(observation: TapObservation): void {
    this.#stats.received++
    this.sink(observation)
  }

  /** A shard closed: start its children, from the same point. */
  async closed(shardId: string): Promise<void> {
    const parent = this.#readers.get(shardId)
    try {
      const shards = await this.#listShards(parent?.startAt ?? this.ctx.since())
      for (const shard of shards) {
        if (shard.ParentShardId === shardId || shard.AdjacentParentShardId === shardId) {
          this.#read(shard.ShardId ?? '', parent?.startAt ?? this.ctx.since())
        }
      }
    } catch (error) {
      this.failed(error)
    }
  }

  throttled(): void {
    this.#stats.throttles++
  }

  failed(error: unknown): void {
    this.#stats.errors++
    this.#stats.lastError = errorSummary(error)
    this.#stats.lastErrorAt = this.ctx.clock.now()
    this.ctx.log.debug(`kinesis tap ${this.name}: ${this.#stats.lastError}`)
  }

  resumed(): Promise<void> {
    return new Promise((resolve) => this.#resume.push(resolve))
  }

  pause(): void {
    this.paused = true
    for (const reader of this.#readers.values()) reader.interrupt()
  }

  resume(): void {
    this.paused = false
    const waiting = this.#resume
    this.#resume = []
    for (const resolve of waiting) resolve()
  }

  async release(): Promise<void> {
    this.#released = true
    for (const reader of this.#readers.values()) reader.stop()
    this.resume()
  }
}

/** A Kinesis stream read directly, within a fixed read budget (spec §9.4). */
export const kinesisTapAdapter: TapAdapter = {
  service: 'kinesis',
  scheme: 'kinesis',
  resolve: (ctx, name) => kinesisAdapter.resolve(ctx, name),

  identity(target: Resolved) {
    return target.arn ?? target.target
  },

  async open(ctx, target, options, sink) {
    return new KinesisTap(ctx, target, options.decode, sink)
  },
}
