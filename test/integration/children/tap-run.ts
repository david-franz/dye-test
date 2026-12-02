// One test process of the M3 exit check: puts an order and waits for the reservation on SNS.
// Run with `node --import jiti/register`; prints the result as JSON.
//
// With TAP_RUN_BARRIER set to a folder, each process waits inside its run (its tap open) until
// TAP_RUN_PARTIES processes have arrived, so they're sure to hold their taps at the same time.
import { readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dye } from '../../../src/index'
import { orders } from './flow'

const name = process.argv[2] ?? 'child'

async function meet(): Promise<void> {
  const barrier = process.env.TAP_RUN_BARRIER
  if (!barrier) return
  await writeFile(join(barrier, name), '')
  const parties = Number(process.env.TAP_RUN_PARTIES ?? 2)
  const until = Date.now() + 30_000
  while ((await readdir(barrier)).length < parties && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

const { value } = await dye.run(
  orders,
  async (run) => {
    await meet()
    await run.put('orderEvents', { orderId: run.dye, qty: 2 })
    const seen = await run.reach('reserved')
    return { dye: run.dye, body: seen.body }
  },
  { name },
)
process.stdout.write(`${JSON.stringify(value)}\n`)
