// A TypeScript test on the same topic as the YAML scenarios: both use the broker's one tap.
import { test } from 'vitest'
import { sns } from '../../../src/aws/index'
import { dye } from '../../../src/index'

test('a TypeScript test hears its own message', async () => {
  const topic = sns.topic(process.env.YAML_SUITE_TOPIC as string, { correlate: '$.body.orderId' })
  await dye.run(async (run) => {
    await run.tap(topic)
    await run.put(topic, { orderId: run.dye })
    await run.reach(topic)
  })
})
