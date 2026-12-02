// M3 step 2 against LocalStack: SNS taps see what reaches a topic, share and lease their queues,
// and never touch the application's own subscriptions.

import { randomBytes } from 'node:crypto'
import {
  GetSubscriptionAttributesCommand,
  ListSubscriptionsByTopicCommand,
  PublishCommand,
} from '@aws-sdk/client-sns'
import { DeleteQueueCommand, ListQueuesCommand } from '@aws-sdk/client-sqs'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { awsConnector } from '../../src/aws/connect'
import { sns } from '../../src/aws/index'
import { snsTapAdapter } from '../../src/aws/sns/tap'
import { clearConfigCache } from '../../src/core/config/load'
import { SessionCache } from '../../src/core/session'
import { createTapHost, tapHostContext } from '../../src/core/taps/session'
import { DyeAssertionError, DyeTapError, DyeTimeoutError, defineFlow, dye } from '../../src/index'
import {
  endpoint,
  localstackResources,
  plain,
  type Queue,
  REGION,
  receivePlain,
} from '../helpers/localstack'
import { configSource, makeTempDir, type TempDir } from '../helpers/temp'

const res = localstackResources('snstap')
const owner = `it${randomBytes(3).toString('hex')}`
let dir: TempDir
let events: { name: string; arn: string }
let fifo: { name: string; arn: string }
let filtered: { name: string; arn: string }
let appQueue: Queue

beforeAll(async () => {
  ;[events, fifo, filtered] = await Promise.all([
    res.topic('order-events'),
    res.topic('order-events.fifo'),
    res.topic('filtered'),
  ])
  appQueue = await res.queue('app')
  await res.subscribe(events.arn, appQueue, { raw: true })
  dir = await makeTempDir()
  clearConfigCache()
  const config = {
    environments: {
      local: { region: REGION, localstack: { endpoint }, createTaps: true },
      // The default: dye-test may not create anything here (spec §1.4 R9).
      shared: { region: REGION, localstack: { endpoint } },
    },
    defaultEnvironment: 'local',
    allowedAccounts: [],
    taps: { warmup: '300ms' },
  }
  vi.stubEnv('DYE_CONFIG', await dir.write('dye.config.ts', configSource(config)))
  vi.stubEnv('DYE_ENV', '')
  vi.stubEnv('DYE_OWNER', owner)
  vi.stubEnv('DYE_CACHE_DIR', dir.path)
}, 60_000)

afterAll(async () => {
  vi.unstubAllEnvs()
  await res.destroy()
  const { QueueUrls = [] } = await plain.sqs.send(
    new ListQueuesCommand({ QueueNamePrefix: `dyetest-${owner}-` }),
  )
  for (const url of QueueUrls) await plain.sqs.send(new DeleteQueueCommand({ QueueUrl: url }))
  await dir.remove()
})

const subscriptions = async (topicArn: string) =>
  (await plain.sns.send(new ListSubscriptionsByTopicCommand({ TopicArn: topicArn })))
    .Subscriptions ?? []

const failure = async (promise: Promise<unknown>) =>
  (await promise.catch((e: unknown) => e)) as Error

describe('an environment without createTaps', () => {
  it('sends to the topic, but creates no tap on it, and creates nothing', async () => {
    const tapQueues = async () =>
      (await plain.sqs.send(new ListQueuesCommand({ QueueNamePrefix: `dyetest-${owner}-` })))
        .QueueUrls ?? []
    const before = await tapQueues()
    const subscribed = (await subscriptions(events.arn)).length
    const checkpoint = sns.topic(events.name, { correlate: '$.body.orderId' })
    const error = await failure(
      dye.run(
        async (run) => {
          await run.put(sns.topic(events.name), { orderId: run.dye })
          await run.tap(checkpoint)
        },
        { env: 'shared' },
      ),
    )
    // It looks for subscribers' logs instead; the topic's only subscriber is a queue no Lambda reads.
    expect(error).toBeInstanceOf(DyeTapError)
    expect(error.message).toContain(
      `dye-test can't watch sns ${events.name} here: createTaps is off, and it found no consumer whose logs see it (not seen: queue ${appQueue.name}, which no Lambda reads`,
    )
    expect(await tapQueues()).toEqual(before)
    expect(await subscriptions(events.arn)).toHaveLength(subscribed)
  })
})

describe('reach on an SNS topic', () => {
  it('sees a flow checkpoint, with the envelope time, attributes and message id', async () => {
    const flow = defineFlow('orders', {
      sources: { orderEvents: sns.topic(events.arn) },
      checkpoints: { published: sns.topic(events.name, { correlate: '$.body.orderId' }) },
    })
    const { value } = await dye.run(flow, async (run) => {
      const put = await run.put('orderEvents', { orderId: run.dye, qty: 2 })
      const seen = await run.reach('published', { match: { body: { qty: 2 } } })
      return { put, seen, id: run.id }
    })
    expect(value.seen.body).toMatchObject({ qty: 2 })
    expect(value.seen.attributes['dye-test-run']).toBe(value.id)
    expect(value.seen.meta.messageId).toBe(value.put.meta.messageId)
    expect(value.seen.at).toMatchObject({ clock: 'aws', precisionMs: 1, source: 'sns Timestamp' })
  })

  it('works ad hoc, after run.tap', async () => {
    const checkpoint = sns.topic(events.name, { correlate: '$.body.orderId' })
    const { value } = await dye.run(async (run) => {
      await run.tap(checkpoint)
      await run.put(sns.topic(events.name), { orderId: run.dye })
      return run.reach(checkpoint)
    })
    expect(value.checkpoint).toBe(events.name)
  })

  it('works on a FIFO topic', async () => {
    const checkpoint = sns.topic(fifo.name, { correlate: '$.body.orderId' })
    const { value } = await dye.run(async (run) => {
      await run.tap(checkpoint)
      await run.put(sns.topic(fifo.name), { orderId: run.dye })
      return run.reach(checkpoint)
    })
    expect(value.meta.sequenceNumber).toEqual(expect.any(String))
  })

  it('filters the subscription to test messages with dye-prefix', async () => {
    const checkpoint = sns.topic(filtered.name, {
      correlate: '$.body.orderId',
      filter: 'dye-prefix',
    })
    await dye.run(async (run) => {
      await run.tap(checkpoint)
      await plain.sns.send(
        new PublishCommand({ TopicArn: filtered.arn, Message: '{"orderId":"app-1"}' }),
      )
      await run.put(sns.topic(filtered.name), { orderId: run.dye })
      await run.reach(checkpoint)
    })
    const [subscription] = await subscriptions(filtered.arn)
    const { Attributes = {} } = await plain.sns.send(
      new GetSubscriptionAttributesCommand({ SubscriptionArn: subscription?.SubscriptionArn }),
    )
    expect(JSON.parse(Attributes.FilterPolicy ?? '')).toEqual({ orderId: [{ prefix: 'dye-' }] })
    expect(Attributes.RawMessageDelivery).toBe('false')
  })

  it("says where the dye was when correlate doesn't find it", async () => {
    const checkpoint = sns.topic(events.name, { correlate: '$.body.orderId' })
    const error = await failure(
      dye.run(async (run) => {
        await run.tap(checkpoint)
        await run.put(sns.topic(events.name), { order: { id: run.dye } })
        await run.reach(checkpoint, { within: '1500ms' })
      }),
    )
    expect(error).toBeInstanceOf(DyeTimeoutError)
    expect(error.message).toContain('near miss: dye found at $.body.order.id in 1 message')
  })
})

describe('never on an SNS topic', () => {
  const checkpoint = () => sns.topic(events.name, { correlate: '$.body.orderId' })

  it('passes when nothing arrives, next to a reach that proves the tap works', async () => {
    await dye.run(async (run) => {
      await run.tap(checkpoint())
      await run.put(sns.topic(events.name), { orderId: run.uid('control') })
      await run.reach(checkpoint(), { equals: run.dyes.control })
      await run.never(checkpoint(), { within: '1s' })
    })
  })

  it('fails when the dye arrives', async () => {
    const error = await failure(
      dye.run(async (run) => {
        await run.tap(checkpoint())
        await run.put(sns.topic(events.name), { orderId: run.dye })
        await run.never(checkpoint(), { within: '3s' })
      }),
    )
    expect(error).toBeInstanceOf(DyeAssertionError)
  })

  it('is inconclusive on a new tap opened after the run acted', async () => {
    const late = await res.topic('late')
    const error = await failure(
      dye.run(async (run) => {
        await run.put(sns.topic(late.name), { orderId: run.dye })
        await run.never(sns.topic(late.name, { correlate: '$.body.orderId' }), { within: '1s' })
      }),
    )
    expect(error).toBeInstanceOf(DyeTapError)
    expect(error.message).toContain('is inconclusive')
  })
})

describe('leases', () => {
  it('lets the next host on this machine reuse the queue, live at once', async () => {
    const topic = await res.topic('leased')
    const sessions = new SessionCache(awsConnector)
    const session = await sessions.get()
    const target = await snsTapAdapter.resolve(tapHostContext(session), topic.arn)
    const first = createTapHost(session)
    const opened = await first.open(snsTapAdapter, { service: 'sns', target, options: {} })
    expect(opened.coversFrom).toBeGreaterThan(Date.now())
    await first.close()

    const second = createTapHost(session)
    const reused = await second.open(snsTapAdapter, { service: 'sns', target, options: {} })
    expect(reused.coversFrom).toBeLessThanOrEqual(Date.now())
    expect(await subscriptions(topic.arn)).toHaveLength(1)

    const third = createTapHost(session)
    await third.open(snsTapAdapter, { service: 'sns', target, options: {} })
    const endpoints = (await subscriptions(topic.arn)).map((s) => s.Endpoint?.split(':').at(-1))
    expect(endpoints.map((e) => e?.slice(-2)).sort()).toEqual(['-0', '-1'])
    await second.close()
    await third.close()
  })

  it("leaves the application's own subscription as it was", async () => {
    const own = (await subscriptions(events.arn)).filter((s) => s.Endpoint === appQueue.arn)
    expect(own).toHaveLength(1)
    const { Attributes = {} } = await plain.sns.send(
      new GetSubscriptionAttributesCommand({ SubscriptionArn: own[0]?.SubscriptionArn }),
    )
    expect(Attributes.RawMessageDelivery).toBe('true')
    // The application still gets every message dye-test published.
    expect((await receivePlain(appQueue.url, 1)).length).toBeGreaterThan(0)
  })
})
