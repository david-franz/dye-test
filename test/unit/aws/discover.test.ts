import {
  EventBridgeClient,
  ListRulesCommand,
  ListTargetsByRuleCommand,
} from '@aws-sdk/client-eventbridge'
import {
  GetFunctionConfigurationCommand,
  LambdaClient,
  ListEventSourceMappingsCommand,
} from '@aws-sdk/client-lambda'
import { ListSubscriptionsByTopicCommand, SNSClient } from '@aws-sdk/client-sns'
import { mockClient } from 'aws-sdk-client-mock'
import { afterEach, describe, expect, it } from 'vitest'
import { consumers, logsFallback } from '../../../src/aws/discover'
import type { Resolved } from '../../../src/core/adapters'
import type { TapHostContext } from '../../../src/core/taps/types'
import { FakeClock } from '../../helpers/fake-clock'
import { hostContext } from '../../helpers/fake-tap'

const ACCOUNT = '111111111111'
const arn = (service: string, resource: string, account = ACCOUNT) =>
  `arn:aws:${service}:us-east-1:${account}:${resource}`
const fn = (name: string, account = ACCOUNT) => arn('lambda', `function:${name}`, account)
const queue = (name: string) => arn('sqs', name)

const sns = mockClient(SNSClient)
const lambda = mockClient(LambdaClient)
const events = mockClient(EventBridgeClient)
afterEach(() => {
  sns.reset()
  lambda.reset()
  events.reset()
})

const ctx = (): TapHostContext => ({
  ...hostContext(new FakeClock()),
  since: () => 0,
  claim: async () => ({ slot: 0, release: async () => {} }),
})

const resolved = (service: string, name: string, target = name): Resolved => ({
  service,
  name,
  target,
  arn: arn(service === 'eventbridge' ? 'events' : service, name),
  account: ACCOUNT,
  region: 'us-east-1',
  fifo: false,
})

/** Functions and the queues that feed them. The `reserve` function logs to a custom group. */
function functions(readers: Record<string, string[]> = {}) {
  lambda.on(GetFunctionConfigurationCommand).callsFake(async ({ FunctionName }) => {
    const name = String(FunctionName).split(':').at(-1)
    return {
      FunctionName: name,
      ...(name === 'reserve' ? { LoggingConfig: { LogGroup: '/custom/reserve' } } : {}),
    }
  })
  lambda.on(ListEventSourceMappingsCommand).callsFake(async ({ EventSourceArn }) => ({
    EventSourceMappings: (readers[String(EventSourceArn)] ?? []).map((name) => ({
      FunctionArn: fn(name),
      State: 'Enabled',
    })),
  }))
}

describe('finding the logs that see a topic', () => {
  it('follows Lambda subscribers and the Lambdas that read subscribed queues', async () => {
    functions({ [queue('reservations')]: ['reserve'] })
    sns.on(ListSubscriptionsByTopicCommand).resolves({
      Subscriptions: [
        { Protocol: 'lambda', Endpoint: fn('notify') },
        { Protocol: 'sqs', Endpoint: queue('reservations') },
        { Protocol: 'sqs', Endpoint: queue('dyetest-me-abc123-11111111-0') },
        { Protocol: 'sqs', Endpoint: queue('audit') },
        { Protocol: 'https', Endpoint: 'https://hooks.example.com/orders' },
        { Protocol: 'lambda', Endpoint: fn('elsewhere', '222222222222') },
      ],
    })
    const found = await consumers(ctx(), 'sns', resolved('sns', 'order-events'))
    expect(found.groups).toEqual([
      { group: '/aws/lambda/notify', why: 'notify subscribes to order-events' },
      { group: '/custom/reserve', why: 'reserve reads reservations, subscribed to order-events' },
    ])
    expect(found.unseen).toEqual([
      "queue audit, which no Lambda reads (name its consumer's log group with logs:)",
      'https subscriber https://hooks.example.com/orders',
      'function elsewhere, in account 222222222222',
    ])
    // dye-test's own tap queue isn't a consumer, so nothing was asked about it.
    expect(
      lambda
        .commandCalls(ListEventSourceMappingsCommand)
        .map((c) => c.args[0].input.EventSourceArn),
    ).toEqual([queue('reservations'), queue('audit')])
  })
})

describe('finding the logs that see a queue', () => {
  it('follows the Lambdas its mappings feed', async () => {
    functions({ [queue('reservations')]: ['reserve', 'reserve'] })
    const found = await consumers(ctx(), 'sqs', resolved('sqs', 'reservations', 'https://sqs/...'))
    expect(found).toEqual({
      groups: [{ group: '/custom/reserve', why: 'reserve reads reservations' }],
      unseen: [],
    })
  })
})

describe('finding the logs that see a bus', () => {
  it("follows its rules' Lambda, log group and queue targets, skipping dye-test's own", async () => {
    functions({ [queue('fulfilment')]: ['fulfil'] })
    events.on(ListRulesCommand).resolves({
      Rules: [
        { Name: 'to-lambda' },
        { Name: 'to-logs' },
        { Name: 'to-queue' },
        { Name: 'off', State: 'DISABLED' },
        { Name: 'dyetest-me-abc123-11111111-0' },
      ],
    })
    events.on(ListTargetsByRuleCommand).callsFake(async ({ Rule }) => ({
      Targets:
        Rule === 'to-lambda'
          ? [{ Id: '1', Arn: fn('notify') }]
          : Rule === 'to-logs'
            ? [{ Id: '1', Arn: arn('logs', 'log-group:/aws/events/orders:*') }]
            : [
                { Id: '1', Arn: queue('fulfilment') },
                { Id: '2', Arn: arn('states', 'stateMachine:ship') },
              ],
    }))
    const found = await consumers(ctx(), 'eventbridge', resolved('eventbridge', 'orders'))
    expect(found.groups).toEqual([
      { group: '/aws/lambda/notify', why: 'notify, target of rule to-lambda' },
      { group: '/aws/events/orders', why: 'rule to-logs logs it' },
      { group: '/aws/lambda/fulfil', why: 'fulfil reads fulfilment, target of rule to-queue' },
    ])
    expect(found.unseen).toEqual([
      `states target ${arn('states', 'stateMachine:ship')} of rule to-queue`,
    ])
    expect(events.commandCalls(ListTargetsByRuleCommand).map((c) => c.args[0].input.Rule)).toEqual([
      'to-lambda',
      'to-logs',
      'to-queue',
    ])
  })
})

describe('the logs fallback', () => {
  it('uses the groups named with logs: instead of looking', async () => {
    const fallback = await logsFallback(ctx(), 'sns', resolved('sns', 'order-events'), {
      logs: ['/ecs/fulfilment'],
    })
    expect(fallback.routes.map((r) => [r.target.name, r.why])).toEqual([
      ['/ecs/fulfilment', 'named with logs:'],
    ])
    expect(fallback.options).toEqual({ unwrap: 'sns' })
    expect(sns.commandCalls(ListSubscriptionsByTopicCommand)).toHaveLength(0)
  })

  it('says why when a call is denied', async () => {
    sns
      .on(ListSubscriptionsByTopicCommand)
      .rejects(Object.assign(new Error('not authorized'), { name: 'AuthorizationError' }))
    await expect(consumers(ctx(), 'sns', resolved('sns', 'order-events'))).rejects.toThrow(
      'sns:ListSubscriptionsByTopic was denied on Topic order-events',
    )
  })
})
