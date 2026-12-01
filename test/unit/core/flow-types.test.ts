// Compile-time checks for flow names (spec §7.1). `npm run typecheck` fails if any line marked
// as an expected error compiles, so these are real tests even though the function never runs.

import { describe, expect, it } from 'vitest'
import { dynamodb, kinesis, s3, sns, sqs } from '../../../src/aws/index'
import type { Observation } from '../../../src/core/adapters'
import { createDye } from '../../../src/core/dye'
import { defineFlow } from '../../../src/core/flow'
import type { Run } from '../../../src/core/run/run'
import { fakeConnector } from '../../helpers/fake-connector'

const orders = defineFlow('orders', {
  sources: {
    ordersIn: kinesis.stream(({ vars }) => `orders-in-${vars.stage}`),
    uploads: s3.bucket('uploads'),
    reservations: sqs.queue('reservations'),
  },
  checkpoints: {
    stored: dynamodb.table('orders', { key: ({ dye }) => ({ orderId: dye }), after: 'ordersIn' }),
    receipt: s3.bucket('receipts', { key: ({ dye }) => `receipts/${dye}.json` }),
    reserved: sns.topic('inventory-events', { correlate: '$.body.orderId' }),
  },
})

async function typeChecks(adhoc: Run): Promise<void> {
  await createDye(fakeConnector()).run(orders, async (run) => {
    await run.put('ordersIn', { orderId: run.dye })
    await run.put('reservations', 'x', { attributes: { kind: 'order' } })
    await run.reach('stored')
    await run.reach('receipt', { within: '10s' })
    await run.reach('stored', { match: (o) => o.meta.table === 'orders' })
    await run.reach('stored', { match: { body: { status: 'STORED' } } })
    // @ts-expect-error a function matcher gets a typed observation
    await run.reach('stored', { match: (o) => o.nope === 1 })
    // @ts-expect-error a misspelt source
    await run.put('orderIn', {})
    // @ts-expect-error a checkpoint isn't a source
    await run.put('stored', {})
    // @ts-expect-error a misspelt checkpoint
    await run.reach('stord')
    // @ts-expect-error a source isn't a checkpoint
    await run.reach('uploads')

    const one: Observation = await run.reach('reserved')
    const many: Observation[] = await run.reach('reserved', { count: 2 })
    // @ts-expect-error with count, reach returns an array
    const notOne: Observation = await run.reach('reserved', { count: 2 })
    // @ts-expect-error without count, it returns one observation
    const notMany: Observation[] = await run.reach('reserved')
    void [one, many, notOne, notMany]
    await run.tap('reserved')
    await run.never('reserved', { within: '5s' })
    // @ts-expect-error never needs within
    await run.never('reserved', {})
    // @ts-expect-error never takes no count
    await run.never('reserved', { within: '5s', count: 2 })
    // @ts-expect-error a misspelt tap
    await run.tap('reservd')
  })

  await adhoc.put(kinesis.stream('orders-in'), {})
  await adhoc.reach(dynamodb.table('orders', { key: { orderId: 'x' } }))
  // @ts-expect-error a run without a flow takes objects, not names
  await adhoc.put('ordersIn', {})
  // @ts-expect-error an SQS queue is never a checkpoint
  await adhoc.reach(sqs.queue('reservations'))

  // @ts-expect-error an SNS checkpoint needs correlate
  sns.topic('events', {})
  // @ts-expect-error a DynamoDB checkpoint needs a key
  dynamodb.table('orders', { timestampFrom: '$.createdAt' })
  // @ts-expect-error DynamoDB items aren't decoded
  dynamodb.table('orders', { key: { id: 'x' }, decode: 'json' })
  // @ts-expect-error a source-only object isn't a checkpoint
  defineFlow('bad', { checkpoints: { events: sns.topic('events') } })
  // @ts-expect-error an SQS queue isn't a checkpoint
  defineFlow('bad', { checkpoints: { queue: sqs.queue('q') } })
}

describe('flow types', () => {
  it('are checked by tsc', () => {
    expect(typeof typeChecks).toBe('function')
    expect(Object.keys(orders.checkpoints)).toEqual(['stored', 'receipt', 'reserved'])
  })
})
