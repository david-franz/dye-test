import { expect, test } from 'vitest'
import { dye } from '../../../src/index'
import { orders } from '../../integration/children/flow'

test('order b reaches inventory through the broker', async () => {
  expect(JSON.parse(process.env.DYE_TEST_BROKER ?? '{}')).toMatchObject({ environment: 'local' })
  await dye.run(orders, async (run) => {
    await run.put('orderEvents', { orderId: run.dye, qty: 1 })
    await run.reach('reserved')
  })
})
