# 4. Writing TypeScript tests

TypeScript tests use the same machinery as YAML scenarios, with the full language around it: closures, your own helpers, `expect`, and generated API clients. They run under any test runner; this chapter shows Vitest and Jest.

## A flow

A flow names a pipeline's sources and checkpoints once, so tests can use the names, and TypeScript checks them:

```ts
// e2e/flows/orders.ts
import { defineFlow } from 'dye-test'
import { dynamodb, kinesis, logs, sns } from 'dye-test/aws'

export const orders = defineFlow('orders', {
  sources: {
    ordersIn: kinesis.stream(({ vars }) => `orders-in-${vars.stage}`),
  },
  checkpoints: {
    stored: dynamodb.table(({ vars }) => `orders-${vars.stage}`, { key: ({ dye }) => ({ orderId: dye }) }),
    reserved: sns.topic(({ vars }) => `inventory-events-${vars.stage}`, { correlate: '$.body.orderId', after: 'stored' }),
    shipped: logs.group(({ vars }) => `/aws/lambda/fulfil-${vars.stage}`),
  },
})
```

Names and keys can be functions: names get `{ environment, vars }`, keys also get `{ dye, dyes }`. `after` names the upstream checkpoint, for the hop times in the trace.

The factories in `dye-test/aws`:

| Factory | As a source | As a checkpoint |
| --- | --- | --- |
| `kinesis.stream(name, { correlate, partitionKey? })` | `PutRecord` | reads the stream |
| `sqs.queue(name, { correlate?, logs? })` | `SendMessage` | through the logs of the Lambdas that read it |
| `sns.topic(name, { correlate, filter?, logs? })` | `Publish` | a temporary queue with `createTaps`, else through its subscribers' logs |
| `eventbridge.bus(name, { correlate?, logs? })` | `PutEvents` | through the logs of its rules' targets |
| `s3.bucket(name, { key })` | `PutObject` | looks the object up |
| `dynamodb.table(name, { key })` | `PutItem` | looks the item up |
| `logs.group(name, { correlate? })` | (not a source) | reads the log group |

Called without options, `sqs.queue`, `sns.topic` and `eventbridge.bus` are sources only. Every checkpoint also takes `match` and `after`.

## A fixture

A fixture creates something through your API for one run, and deletes it afterwards:

```ts
// e2e/fixtures/sku.ts
import { defineFixture } from 'dye-test'

export const sku = defineFixture('sku', {
  create: async ({ api, run }, params: { stock: number }) => {
    const res = await api.inventory.post('/skus', { name: run.dye, stock: params.stock })
    return { id: res.body.id as string }
  },
  delete: async ({ api }, data) => {
    await api.inventory.delete(`/skus/${data.id}`)
  },
})
```

What `create` returns must be plain JSON, and `delete` must work from that data alone. That's what lets `dye sweep` delete it later if the run crashes. List fixture modules in the config (`fixtures: ['e2e/fixtures/*.ts']`) so sweep and YAML (`use: sku`) can find them by name.

## A test

```ts
// e2e/orders.test.ts
import { expect, test } from 'vitest'
import { dye } from 'dye-test'
import { sku } from './fixtures/sku'
import { orders } from './flows/orders'

test('order reserves stock', () =>
  dye.run(orders, async (run) => {
    const item = await run.fixture(sku, { stock: 5 })

    await run.put('ordersIn', { orderId: run.dye, sku: item.id, qty: 2 })
    await run.reach('stored')
    await run.reach('reserved', { match: { body: { type: 'StockReserved' } } })

    await run.eventually('stock', async () => {
      const res = await run.api.inventory.get(`/skus/${item.id}`)
      expect(res.status).toBe(200)
      expect(res.body.stock).toBe(3)
    })

    expect(run.trace.between('ordersIn', 'reserved')).toBeLessThan(5_000)
  }))
```

`dye.run(flow, fn, options?)` is the only way to start a run. It resolves to `{ value, trace, report }`, or throws an error whose message ends with the trace. Without a flow, `dye.run(fn)` takes checkpoint objects directly: `run.reach(sns.topic('events', { correlate: '$.body.id' }))`.

## What a run can do

| | |
| --- | --- |
| `run.dye`, `run.dyes`, `run.uid(name, spec?)` | the primary dye, all of them, and a new one |
| `run.id`, `run.short`, `run.environment`, `run.vars` | about the run |
| `run.fixture(fixture, params?)` | create a fixture; it's deleted at the end |
| `run.put(source, payload, options?)` | send data; returns `{ id, at, meta }` |
| `run.reach(checkpoint, options?)` | wait for the dye; returns the observation, or an array with `count` |
| `run.never(checkpoint, { within })` | check the dye doesn't show up |
| `run.tap(checkpoint)` | start watching now, for a checkpoint not in the flow |
| `run.eventually(label, fn, { within?, interval? })` | retry `fn` until it stops throwing |
| `run.step(label, fn)` | a traced step of your own |
| `run.sleep(duration)` | wait |
| `run.onCleanup(fn, label?)` | your own cleanup, run at the end |
| `run.api.<name>`, `run.http` | HTTP clients for the config's APIs, and for absolute URLs |
| `run.fetch` | a `fetch` for generated API clients (below) |
| `run.aws.config` | SDK client config for this environment: `new XClient(run.aws.config)` |
| `run.trace` | `between(a, b)` in ms, `span(a, b)`, `entries`, `format()` |
| `run.signal` | aborted when the run times out or is interrupted |

**Open taps before you act.** Flow checkpoints are watched before the test body starts. For a checkpoint that isn't in the flow, call `await run.tap(checkpoint)` before the put or fixture that triggers it. Otherwise, a new SNS queue might not be live in time; dye-test then fails with an error saying so rather than risk missing the message.

**Errors.** Everything dye-test throws extends `DyeError`: `DyeConfigError`, `DyeAuthError`, `DyeGuardError`, `DyeNotReadyError`, `DyeTimeoutError`, `DyeAssertionError`, `DyeTapError`, `DyeHttpError` and `DyeCleanupError`, all exported from `dye-test`.

## HTTP

`run.api.inventory.get(path)`, `.post(path, body)`, `.put`, `.patch`, `.delete` and `.request({ method, path, query, headers, body })` return `{ status, headers, body }`. They never throw on a non-2xx status, only on network errors and timeouts (10 s). Requests carry an `x-dye-test-run` header with the run id, and are recorded for the trace and for `eventually`'s timeout message.

Configure APIs in `dye.config.ts`: `baseUrl`, `headers` (static, or a function), `timeout`, and `sigv4: true` to sign requests with the environment's credentials (API Gateway with IAM auth).

Generated clients work through `run.fetch`, which applies the same configuration by URL:

```ts
import createClient from 'openapi-fetch'
import type { paths } from '../generated/inventory'

const inventory = createClient<paths>({ baseUrl: run.vars.inventoryApi as string, fetch: run.fetch })
const { data } = await inventory.GET('/skus/{id}', { params: { path: { id: item.id } } })
```

## Vitest

Use a separate Vitest project for end-to-end tests, with a long timeout (dye-test enforces its own, shorter ones) and dye-test's global setup:

```ts
// vitest.e2e.config.ts
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['e2e/**/*.test.ts'],
    globalSetup: ['dye-test/vitest/setup'],
    testTimeout: 10 * 60_000,
  },
})
```

The global setup signs in and checks the account once, runs the readiness checks, prints the banner, sweeps your stale taps, and starts a *broker* so that every worker shares one set of taps. Without it, tests still work, but each worker process watches separately.

### YAML scenarios in Vitest

`yamlSuite` turns scenarios into Vitest tests, so YAML and TypeScript run in one invocation and share the broker:

```ts
// e2e/scenarios.test.ts
import { yamlSuite } from 'dye-test/vitest'

await yamlSuite('e2e/**/*.dye.yaml', { tags: ['smoke'] })
```

## Jest

```js
// jest.e2e.config.js
module.exports = {
  testMatch: ['**/e2e/**/*.test.ts'],
  globalSetup: 'dye-test/jest/setup',
  globalTeardown: 'dye-test/jest/teardown',
  testTimeout: 10 * 60_000,
}
```

dye-test ships CommonJS as well as ESM, so it works with Jest setups that compile to CommonJS.

Next: [Watching your pipeline](05-watching.md).
