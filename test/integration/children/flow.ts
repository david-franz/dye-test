// The pipeline the M3 exit check's child processes test: order-events in, inventory-events out.
import { sns } from '../../../src/aws/index'
import { defineFlow } from '../../../src/index'

export const orders = defineFlow('orders', {
  sources: { orderEvents: sns.topic(({ vars }) => vars.orderEvents as string) },
  checkpoints: {
    reserved: sns.topic(({ vars }) => vars.inventoryEvents as string, {
      correlate: '$.body.orderId',
      match: { body: { type: 'StockReserved' } },
    }),
  },
})
