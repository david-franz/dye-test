import { ListSubscriptionsByTopicCommand, SNSClient, UnsubscribeCommand } from '@aws-sdk/client-sns'
import {
  DeleteQueueCommand,
  GetQueueUrlCommand,
  ListQueuesCommand,
  ListQueueTagsCommand,
  SQSClient,
} from '@aws-sdk/client-sqs'
import { mockClient } from 'aws-sdk-client-mock'
import { afterEach, describe, expect, it } from 'vitest'
import { snsTapAdapter, TAGS } from '../../../src/aws/sns/tap'
import type { SweepFilter, TapHostContext } from '../../../src/core/taps/types'
import { FakeClock } from '../../helpers/fake-clock'
import { hostContext } from '../../helpers/fake-tap'

const TOPIC = 'arn:aws:sns:us-east-1:111111111111:order-events'
const url = (name: string) => `https://sqs.us-east-1.amazonaws.com/111111111111/${name}`
const arn = (name: string) => `arn:aws:sqs:us-east-1:111111111111:${name}`
const HOUR = 3_600_000

const sqs = mockClient(SQSClient)
const sns = mockClient(SNSClient)
afterEach(() => {
  sqs.reset()
  sns.reset()
})

const clock = new FakeClock(Date.UTC(2026, 11, 1, 12))
const ctx: TapHostContext = {
  ...hostContext(clock),
  since: () => clock.now(),
  claim: async () => ({ slot: 0, release: async () => {} }),
}
const filter = (over: Partial<SweepFilter> = {}): SweepFilter => ({
  owner: 'tester',
  allOwners: false,
  olderThanMs: 2 * HOUR,
  dryRun: false,
  targets: [],
  held: () => false,
  ...over,
})
const iso = (msAgo: number) => new Date(clock.now() - msAgo).toISOString()

function queues(entries: Record<string, Record<string, string>>) {
  sqs.on(ListQueuesCommand).callsFake(async (input) => ({
    QueueUrls: Object.keys(entries)
      .filter((name) => name.startsWith(input.QueueNamePrefix))
      .map(url),
  }))
  sqs.on(ListQueueTagsCommand).callsFake(async (input) => ({
    Tags: entries[input.QueueUrl.split('/').at(-1)],
  }))
  sqs.on(DeleteQueueCommand).resolves({})
  sns.on(UnsubscribeCommand).resolves({})
}

const tags = (owner: string, heartbeatAgo: number, name: string) => ({
  [TAGS.managed]: 'true',
  [TAGS.owner]: owner,
  [TAGS.heartbeat]: iso(heartbeatAgo),
  [TAGS.topic]: TOPIC,
  [TAGS.subscription]: `${TOPIC}:${name}`,
})

describe('sweeping SNS taps', () => {
  it("unsubscribes and deletes your idle taps, and leaves fresh, held and others' alone", async () => {
    queues({
      'dyetest-tester-abc123-11111111-0': tags('tester', 3 * HOUR, 'old'),
      'dyetest-tester-abc123-11111111-1': tags('tester', 10 * 60_000, 'fresh'),
      'dyetest-tester-abc123-22222222-0': tags('tester', 3 * HOUR, 'held'),
      'dyetest-other-abc123-11111111-0': tags('other', 3 * HOUR, 'theirs'),
    })
    sns.on(ListSubscriptionsByTopicCommand).resolves({
      Subscriptions: [
        {
          SubscriptionArn: `${TOPIC}:old`,
          Protocol: 'sqs',
          Endpoint: arn('dyetest-tester-abc123-11111111-0'),
        },
      ],
    })
    sqs.on(GetQueueUrlCommand).resolves({ QueueUrl: 'exists' })
    const actions = await snsTapAdapter.sweep?.(
      ctx,
      filter({ held: (name) => name === 'dyetest-tester-abc123-22222222-0' }),
    )
    expect(actions).toEqual([
      {
        kind: 'tap',
        name: 'dyetest-tester-abc123-11111111-0',
        reason: 'idle 3h, topic order-events',
        status: 'removed',
      },
    ])
    expect(sns.commandCalls(UnsubscribeCommand).map((c) => c.args[0].input)).toEqual([
      { SubscriptionArn: `${TOPIC}:old` },
    ])
    expect(sqs.commandCalls(DeleteQueueCommand).map((c) => c.args[0].input.QueueUrl)).toEqual([
      url('dyetest-tester-abc123-11111111-0'),
    ])
  })

  it("only lists what it would remove on a dry run, and takes others' only with allOwners", async () => {
    queues({ 'dyetest-other-abc123-11111111-0': tags('other', 3 * HOUR, 'theirs') })
    sns.on(ListSubscriptionsByTopicCommand).resolves({ Subscriptions: [] })
    expect(await snsTapAdapter.sweep?.(ctx, filter({ dryRun: true }))).toEqual([])
    const all = await snsTapAdapter.sweep?.(ctx, filter({ dryRun: true, allOwners: true }))
    expect(all?.map((a) => [a.name, a.status])).toEqual([
      ['dyetest-other-abc123-11111111-0', 'would remove'],
    ])
    expect(sqs.commandCalls(DeleteQueueCommand)).toHaveLength(0)
  })

  it('removes subscriptions whose dye-test queue no longer exists', async () => {
    queues({})
    sns.on(ListSubscriptionsByTopicCommand).resolves({
      Subscriptions: [
        {
          SubscriptionArn: `${TOPIC}:gone`,
          Protocol: 'sqs',
          Endpoint: arn('dyetest-tester-abc123-33333333-0'),
        },
        {
          SubscriptionArn: `${TOPIC}:live`,
          Protocol: 'sqs',
          Endpoint: arn('dyetest-tester-abc123-44444444-0'),
        },
        { SubscriptionArn: `${TOPIC}:app`, Protocol: 'sqs', Endpoint: arn('orders') },
        { SubscriptionArn: `${TOPIC}:theirs`, Protocol: 'sqs', Endpoint: arn('dyetest-other-x-0') },
      ],
    })
    sqs
      .on(GetQueueUrlCommand, { QueueName: 'dyetest-tester-abc123-33333333-0' })
      .rejects(Object.assign(new Error('gone'), { name: 'QueueDoesNotExist' }))
      .on(GetQueueUrlCommand, { QueueName: 'dyetest-tester-abc123-44444444-0' })
      .resolves({ QueueUrl: 'exists' })
    const target = {
      service: 'sns',
      name: 'order-events',
      target: TOPIC,
      arn: TOPIC,
      account: '111111111111',
      region: 'us-east-1',
      fifo: false,
    }
    const actions = await snsTapAdapter.sweep?.(ctx, filter({ targets: [target] }))
    expect(actions?.map((a) => [a.kind, a.name, a.status])).toEqual([
      ['subscription', `${TOPIC}:gone`, 'removed'],
    ])
    expect(
      sns.commandCalls(UnsubscribeCommand).map((c) => c.args[0].input.SubscriptionArn),
    ).toEqual([`${TOPIC}:gone`])
  })
})
