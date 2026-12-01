// One test process of the M3 exit check: puts an order and waits for the reservation on SNS.
// Run with `node --import jiti/register`; prints the result as JSON.
import { dye } from '../../../src/index'
import { orders } from './flow'

const { value } = await dye.run(
  orders,
  async (run) => {
    await run.put('orderEvents', { orderId: run.dye, qty: 2 })
    const seen = await run.reach('reserved')
    return { dye: run.dye, body: seen.body }
  },
  { name: process.argv[2] ?? 'child' },
)
process.stdout.write(`${JSON.stringify(value)}\n`)
