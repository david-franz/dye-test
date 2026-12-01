// A test process that dies mid-run: it opens a tap, writes to S3, says where, then waits to be
// killed. The ledger and the leased tap queue are what it leaves behind.
import { s3 } from '../../../src/aws/index'
import { dye } from '../../../src/index'
import { orders } from './flow'

await dye.run(orders, async (run) => {
  const key = `crash/${run.dye}`
  await run.put(s3.bucket(run.vars.uploads as string), 'left behind', { key })
  process.stdout.write(`${JSON.stringify({ key })}\n`)
  await new Promise(() => {})
})
