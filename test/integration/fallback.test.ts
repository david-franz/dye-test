// M5 step 4 against LocalStack: with createTaps off, SNS, SQS and EventBridge checkpoints are
// watched through the logs of the Lambdas that consume them, found with read-only calls. The
// Lambdas never run here (LocalStack has no Docker for them), so the test writes their log lines,
// as each would log its incoming event.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { awsConnector } from '../../src/aws/connect'
import { eventbridge, sns, sqs } from '../../src/aws/index'
import { doctorCommand } from '../../src/cli/commands/doctor'
import { clearConfigCache } from '../../src/core/config/load'
import { SessionCache } from '../../src/core/session'
import { DyeTapError, dye } from '../../src/index'
import { recordAwsCommands } from '../helpers/aws-recorder'
import { endpoint, localstackResources, type Queue, REGION } from '../helpers/localstack'
import { configSource, makeTempDir, type TempDir } from '../helpers/temp'

const res = localstackResources('fallback')
let dir: TempDir
let configFile: string
let topic: { name: string; arn: string }
let reservations: Queue
let bus: { name: string; arn: string }
type Fn = Awaited<ReturnType<typeof res.lambda>>
let notify: Fn
let reserve: Fn
let fulfil: Fn

beforeAll(async () => {
  topic = await res.topic('inventory-events')
  reservations = await res.queue('reservations')
  bus = await res.bus('orders')
  // notify subscribes to the topic; reserve reads a queue subscribed to it, and logs to a custom
  // group; fulfil is the target of the bus's rule.
  ;[notify, reserve, fulfil] = await Promise.all([
    res.lambda('notify'),
    res.lambda('reserve', { logGroup: true }),
    res.lambda('fulfil'),
  ])
  await res.subscribeLambda(topic.arn, notify.arn)
  await res.subscribe(topic.arn, reservations)
  await res.feed(reservations, reserve.name)
  await res.ruleToLambda(bus.name, { source: ['dye-test.it'] }, fulfil.arn)

  dir = await makeTempDir()
  clearConfigCache()
  // createTaps is off: nothing may be created, so every tap checkpoint falls back to logs.
  const config = {
    environments: { local: { region: REGION, localstack: { endpoint } } },
    defaultEnvironment: 'local',
    allowedAccounts: [],
    taps: { logsPollInterval: '200ms' },
  }
  configFile = await dir.write('dye.config.ts', configSource(config))
  vi.stubEnv('DYE_CONFIG', configFile)
  vi.stubEnv('DYE_ENV', '')
}, 120_000)

afterAll(async () => {
  vi.unstubAllEnvs()
  await dir.remove()
  await res.destroy()
})

/** An SNS envelope, as SNS delivers it to a Lambda or a queue. */
const envelope = (message: unknown, id: string) => ({
  Type: 'Notification',
  MessageId: id,
  TopicArn: topic.arn,
  Message: JSON.stringify(message),
  Timestamp: new Date().toISOString(),
  MessageAttributes: {},
})

/** A structured line in which a Lambda logs its whole incoming event. */
const logged = (event: unknown) =>
  JSON.stringify({ level: 'INFO', message: 'Lambda invocation event', event })

const failure = async (promise: Promise<unknown>) =>
  (await promise.catch((e: unknown) => e)) as Error

describe('an SNS checkpoint with createTaps off', () => {
  it("is seen through its subscribers' logs, unwrapped, with match, creating nothing", async () => {
    const recorder = recordAwsCommands()
    const checkpoint = sns.topic(topic.name, { correlate: '$.body.orderId' })
    const { value, report } = await dye.run(async (run) => {
      await run.tap(checkpoint)
      const order = { orderId: run.dye, type: 'StockReserved', qty: 2 }
      await run.put(sns.topic(topic.name), order)
      // reserve logs the SQS record whose body is the SNS envelope; notify logs the SNS event.
      await reserve.write(
        logged({
          Records: [
            {
              eventSource: 'aws:sqs',
              messageId: 'q1',
              body: JSON.stringify(envelope(order, 'm1')),
            },
          ],
        }),
      )
      await notify.write(
        logged({ Records: [{ EventSource: 'aws:sns', Sns: envelope(order, 'm1') }] }),
      )
      return run.reach(checkpoint, {
        match: { body: { type: 'StockReserved', qty: 2 } },
        within: '20s',
      })
    })
    recorder.stop()
    expect(value.body).toMatchObject({ type: 'StockReserved', qty: 2 })
    expect(String(value.meta.via)).toContain(
      `${notify.logGroup} (${notify.name} subscribes to ${topic.name})`,
    )
    expect(String(value.meta.via)).toContain(
      `${reserve.logGroup} (${reserve.name} reads ${reservations.name}, subscribed to ${topic.name})`,
    )
    // Two consumers logged one SNS message; reach returns on the first, so the other may or may
    // not have been counted as its duplicate yet (keys by message id are unit-tested).
    expect(report.entries.find((e) => e.kind === 'reach')?.label).toBe(
      `sns ${topic.name} (via logs)`,
    )
    // Nothing created: no queue, no subscription.
    const sent = recorder.names()
    expect(sent.filter((n) => /CreateQueue|Subscribe|TagQueue/.test(n))).toEqual([])
    expect(sent).toContain('sns:ListSubscriptionsByTopic')
    expect(sent).toContain('lambda:ListEventSourceMappings')
  })

  it('treats never as inconclusive', async () => {
    const error = await failure(
      dye.run((run) =>
        run.never(sns.topic(topic.name, { correlate: '$.body.orderId' }), { within: '1s' }),
      ),
    )
    expect(error).toBeInstanceOf(DyeTapError)
    expect(error.message).toContain('is inconclusive')
  })
})

describe('an SQS checkpoint', () => {
  it('is seen through the Lambda that reads the queue, never by reading it', async () => {
    const recorder = recordAwsCommands()
    const { value } = await dye.run(async (run) => {
      const checkpoint = sqs.queue(reservations.name, { correlate: '$.body.orderId' })
      await run.tap(checkpoint)
      await reserve.write(
        logged({
          Records: [
            { eventSource: 'aws:sqs', messageId: 'q2', body: JSON.stringify({ orderId: run.dye }) },
          ],
        }),
      )
      return run.reach(checkpoint, { within: '20s' })
    })
    recorder.stop()
    expect(value.meta.via).toBe(
      `logs ${reserve.logGroup} (${reserve.name} reads ${reservations.name})`,
    )
    expect(recorder.names().filter((n) => /ReceiveMessage/.test(n))).toEqual([])
  })
})

describe('an EventBridge checkpoint', () => {
  it("is seen through its rules' targets' logs", async () => {
    const { value } = await dye.run(async (run) => {
      const checkpoint = eventbridge.bus(bus.name, { correlate: '$.body.orderId' })
      await run.tap(checkpoint)
      await run.put(
        eventbridge.bus(bus.name),
        { orderId: run.dye },
        { source: 'dye-test.it', detailType: 'OrderPlaced' },
      )
      await fulfil.write(
        logged({
          id: 'ev-1',
          source: 'dye-test.it',
          'detail-type': 'OrderPlaced',
          detail: { orderId: run.dye },
        }),
      )
      return run.reach(checkpoint, { within: '20s' })
    })
    expect(value.meta.via).toContain(`${fulfil.logGroup} (${fulfil.name}, target of rule`)
    expect(value.meta.unwrapped).toBe('eventbridge event')
  })
})

describe('dye doctor', () => {
  it('says where each checkpoint will be watched from', async () => {
    const scenario = await dir.write(
      'e2e/routes.dye.yaml',
      `name: routes
steps:
  - reach: sns://${topic.name}
    correlate: $.body.orderId
  - reach: sqs://${reservations.name}
  - reach: sqs://${res.prefix}-nobody-reads-this
`,
    )
    await res.queue('nobody-reads-this')
    const out: string[] = []
    await doctorCommand(
      [scenario],
      {},
      new SessionCache(awsConnector),
      { out: (t) => out.push(t), err: () => {}, setExitCode: () => {} },
      { config: configFile },
      { env: { ...process.env, DYE_CONFIG: configFile } },
    )
    const text = out.join('\n')
    expect(text).toContain('taps: createTaps is off, so dye-test creates nothing here')
    expect(text).toMatch(new RegExp(`✓ watch sns ${topic.name} +through logs .*${notify.logGroup}`))
    expect(text).toMatch(
      new RegExp(`✓ watch sqs ${reservations.name} +through logs ${reserve.logGroup}`),
    )
    expect(text).toMatch(/✗ watch sqs .*nobody-reads-this +no consumer whose logs see it was found/)
    // Only watching, and through logs: read is all it needs.
    expect(text).toContain('permissions: read (example policies in docs/iam: dye-test-read.json)')
  }, 60_000)
})
