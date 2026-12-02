// Finding the logs that see a topic's, queue's or bus's messages (spec §9.9), with read-only
// calls: who subscribes to the topic, which Lambda reads the queue, what the bus's rules target.
// Used when a checkpoint can't be watched directly.

import { ListRulesCommand, ListTargetsByRuleCommand } from '@aws-sdk/client-eventbridge'
import {
  GetFunctionConfigurationCommand,
  LambdaClient,
  ListEventSourceMappingsCommand,
} from '@aws-sdk/client-lambda'
import { paginateListSubscriptionsByTopic, SNSClient } from '@aws-sdk/client-sns'
import type { Resolved } from '../core/adapters'
import { parseArn } from '../core/arn'
import type { TapFallback, TapHostContext, TapOptions } from '../core/taps/types'
import { PREFIX } from './allowlist'
import { clientFor } from './clients'
import { eventbridgeClient } from './eventbridge'
import { logsAdapter } from './logs'
import { logsTapAdapter } from './logs/tap'
import type { UnwrapKind } from './logs/unwrap'
import { explainAwsError } from './resources'

type Ctx = Pick<TapHostContext, 'awsConfig' | 'account' | 'log'>

/** Log groups that see a resource's messages, and what can't be seen. */
export interface Consumers {
  groups: { group: string; why: string }[]
  unseen: string[]
}

function lambdaClient(ctx: Ctx): LambdaClient {
  return clientFor(ctx, 'lambda', (config) => new LambdaClient(config))
}

const short = (arn: string) => parseArn(arn)?.resource.split(/[/:]/).at(-1) ?? arn

/** A function's log group: its LoggingConfig's, else `/aws/lambda/<name>`. */
async function logGroupOf(ctx: Ctx, functionArn: string): Promise<string> {
  try {
    const config = await lambdaClient(ctx).send(
      new GetFunctionConfigurationCommand({ FunctionName: functionArn }),
    )
    return (
      config.LoggingConfig?.LogGroup ?? `/aws/lambda/${config.FunctionName ?? short(functionArn)}`
    )
  } catch (error) {
    throw explainAwsError(error, {
      action: 'lambda:GetFunctionConfiguration',
      resource: `Function ${short(functionArn)}`,
    })
  }
}

/** The functions an SQS queue's event source mappings feed. */
async function readersOf(ctx: Ctx, queueArn: string): Promise<string[]> {
  const functions: string[] = []
  let marker: string | undefined
  try {
    do {
      const out = await lambdaClient(ctx).send(
        new ListEventSourceMappingsCommand({ EventSourceArn: queueArn, Marker: marker }),
      )
      for (const mapping of out.EventSourceMappings ?? []) {
        if (mapping.FunctionArn && mapping.State !== 'Disabled') functions.push(mapping.FunctionArn)
      }
      marker = out.NextMarker
    } while (marker)
  } catch (error) {
    throw explainAwsError(error, {
      action: 'lambda:ListEventSourceMappings',
      resource: `Queue ${short(queueArn)}`,
    })
  }
  return functions
}

/** A function in this account, whose logs dye-test can read; else why not. */
function readable(ctx: Ctx, arn: string): string | undefined {
  const account = parseArn(arn)?.account
  return account && account !== ctx.account ? `${short(arn)}, in account ${account}` : undefined
}

/** Adds the log groups of the Lambdas that read a queue, or says nobody it can see does. */
async function throughQueue(ctx: Ctx, out: Consumers, queueArn: string, why: string) {
  const readers = await readersOf(ctx, queueArn)
  if (readers.length === 0) {
    out.unseen.push(
      `queue ${short(queueArn)}, which no Lambda reads (name its consumer's log group with logs:)`,
    )
  }
  for (const fn of readers) {
    const other = readable(ctx, fn)
    if (other) out.unseen.push(`function ${other}`)
    else out.groups.push({ group: await logGroupOf(ctx, fn), why: `${short(fn)} ${why}` })
  }
}

async function snsConsumers(ctx: Ctx, topic: Resolved): Promise<Consumers> {
  const out: Consumers = { groups: [], unseen: [] }
  const topicArn = topic.arn ?? topic.target
  try {
    for await (const page of paginateListSubscriptionsByTopic(
      { client: clientFor(ctx, 'sns', (config) => new SNSClient(config)) },
      { TopicArn: topicArn },
    )) {
      for (const sub of page.Subscriptions ?? []) {
        const endpoint = sub.Endpoint ?? ''
        if (sub.Protocol === 'lambda') {
          const other = readable(ctx, endpoint)
          if (other) out.unseen.push(`function ${other}`)
          else {
            out.groups.push({
              group: await logGroupOf(ctx, endpoint),
              why: `${short(endpoint)} subscribes to ${topic.name}`,
            })
          }
        } else if (sub.Protocol === 'sqs') {
          // dye-test's own tap queues aren't consumers.
          if (short(endpoint).startsWith(PREFIX)) continue
          await throughQueue(
            ctx,
            out,
            endpoint,
            `reads ${short(endpoint)}, subscribed to ${topic.name}`,
          )
        } else {
          out.unseen.push(`${sub.Protocol ?? 'unknown'} subscriber ${endpoint}`)
        }
      }
    }
  } catch (error) {
    throw explainAwsError(error, {
      action: 'sns:ListSubscriptionsByTopic',
      resource: `Topic ${topic.name}`,
    })
  }
  return out
}

async function eventbridgeConsumers(ctx: Ctx, bus: Resolved): Promise<Consumers> {
  const out: Consumers = { groups: [], unseen: [] }
  const client = eventbridgeClient(ctx)
  const rules: string[] = []
  let token: string | undefined
  try {
    do {
      const page = await client.send(
        new ListRulesCommand({ EventBusName: bus.target, NextToken: token }),
      )
      for (const rule of page.Rules ?? []) {
        if (rule.Name && !rule.Name.startsWith(PREFIX) && rule.State !== 'DISABLED')
          rules.push(rule.Name)
      }
      token = page.NextToken
    } while (token)
  } catch (error) {
    throw explainAwsError(error, { action: 'events:ListRules', resource: `Event bus ${bus.name}` })
  }
  for (const rule of rules) {
    let next: string | undefined
    try {
      do {
        const page = await client.send(
          new ListTargetsByRuleCommand({ Rule: rule, EventBusName: bus.target, NextToken: next }),
        )
        for (const target of page.Targets ?? []) {
          const arn = target.Arn ?? ''
          const service = parseArn(arn)?.service
          if (service === 'lambda') {
            const other = readable(ctx, arn)
            if (other) out.unseen.push(`function ${other}`)
            else
              out.groups.push({
                group: await logGroupOf(ctx, arn),
                why: `${short(arn)}, target of rule ${rule}`,
              })
          } else if (service === 'logs') {
            const group = (parseArn(arn)?.resource ?? '')
              .replace(/^log-group:/, '')
              .replace(/:\*$/, '')
            out.groups.push({ group, why: `rule ${rule} logs it` })
          } else if (service === 'sqs') {
            await throughQueue(ctx, out, arn, `reads ${short(arn)}, target of rule ${rule}`)
          } else {
            out.unseen.push(`${service ?? 'unknown'} target ${arn} of rule ${rule}`)
          }
        }
        next = page.NextToken
      } while (next)
    } catch (error) {
      throw explainAwsError(error, { action: 'events:ListTargetsByRule', resource: `Rule ${rule}` })
    }
  }
  return out
}

/** Who consumes a resource's messages, as log groups (spec §9.9). */
export async function consumers(ctx: Ctx, kind: UnwrapKind, target: Resolved): Promise<Consumers> {
  let found: Consumers
  if (kind === 'sns') found = await snsConsumers(ctx, target)
  else if (kind === 'eventbridge') found = await eventbridgeConsumers(ctx, target)
  else {
    found = { groups: [], unseen: [] }
    await throughQueue(ctx, found, target.arn ?? target.target, `reads ${target.name}`)
  }
  // One group per function, however many ways it consumes the resource.
  const byGroup = new Map(found.groups.map((g) => [g.group, g] as const))
  found.groups = [...byGroup.values()]
  return found
}

/**
 * The fallback for a tap that can't open (spec §9.9): the log groups named with `logs:`, else the
 * consumers discovery finds, read by logs taps that unwrap each line back to the message.
 */
export async function logsFallback(
  ctx: TapHostContext,
  kind: UnwrapKind,
  target: Resolved,
  options: TapOptions,
): Promise<TapFallback> {
  const named = options.logs ?? []
  const found =
    named.length > 0
      ? { groups: named.map((group) => ({ group, why: 'named with logs:' })), unseen: [] }
      : await consumers(ctx, kind, target)
  const routes = await Promise.all(
    found.groups.map(async ({ group, why }) => ({
      target: await logsAdapter.resolve(ctx, group),
      why,
    })),
  )
  return { adapter: logsTapAdapter, routes, options: { unwrap: kind }, unseen: found.unseen }
}
