# dye-test

End-to-end tests for event-driven systems on AWS. Put uniquely marked data in at one end, see where it comes out, and find out which hop broke or was slow, without changing your services.

> **Status: 0.1.0 alpha.** Install it with `npm install --save-dev dye-test@next`. Everything below runs against LocalStack in dye-test's own tests; real-AWS use is being proven now, so expect rough edges. The [user guide](docs/guide/README.md) explains how it all works.

The name comes from the plumber's dye test: put coloured dye in one end of the pipes and see where it shows up.

## Why

A typical AWS pipeline is a chain of asynchronous hops:

```text
Kinesis → Lambda → DynamoDB + SNS → SQS → Lambda → API → outbox → SNS → SQS → ECS service → API
```

Unit tests and mocks can't tell you whether that chain works. IAM, subscriptions, filter policies, serialisation and timing only show up when the real services are connected.

So teams hand-roll end-to-end tests: put a message in, sleep, call an API, check a number, delete what they can. Those tests usually:

- handle one kind of input
- collide when two people, or two CI jobs, run them at the same time
- leave data behind when they fail
- fail with "timed out after 60s" and no clue which hop broke

dye-test does that pattern properly, once, so you don't have to rebuild it in every repo.

## What it does

- **Sends** marked data into Kinesis, SQS, SNS, EventBridge, S3, DynamoDB or an HTTP API.
- **Watches** for it downstream: on Kinesis streams, in DynamoDB items and S3 objects, in CloudWatch logs, on SNS topics, SQS queues and EventBridge buses, and in API responses.
- **Asserts** on the end result, usually with an API call.
- **Records a trace:** which checkpoints the data reached, when, and how long each hop took.
- **Cleans up**, even when a test fails or the process crashes.

It's built on four principles:

- **Zero changes to your services.** You don't deploy anything into your stack, change any code or change any configuration. dye-test only uses what your environment already exposes.
- **Safe in shared environments.** Many people and CI jobs can run tests at once without interfering. dye-test refuses to run in an AWS account you haven't allowed, creates nothing unless you let it, and never reads from your application's queues.
- **Tells you where it got stuck.** A failure says which checkpoints were reached, which one wasn't, and what it saw instead.
- **YAML or TypeScript.** Use YAML for quick, throwaway checks. Use TypeScript for tests that live in your repo and run under Vitest or Jest.

## A quick look

This test creates its own SKU, sends an order into Kinesis, follows it through DynamoDB and SNS, and checks the stock level through the API:

```yaml
name: order reserves stock
fixtures:
  - id: sku
    create:
      call: POST /skus
      api: inventory
      body: { name: "${dye}", stock: 5 }
      expect: { status: 201 }
    data: { id: $.body.id }
    delete:
      call: DELETE /skus/${fixtures.sku.id}
      api: inventory
steps:
  - id: send
    put: kinesis://orders-in-${vars.stage}
    body: { orderId: "${dye}", sku: "${fixtures.sku.id}", qty: 2 }
  - id: stored
    reach: dynamodb://orders-${vars.stage}
    key: { orderId: "${dye}" }
  - id: reserved
    reach: sns://inventory-events-${vars.stage}
    correlate: $.body.orderId
    match: { body: { type: StockReserved } }
  - id: stock
    eventually: GET /skus/${fixtures.sku.id}
    api: inventory
    expect: { status: 200, body: { stock: 3 } }
assert:
  - latency: { from: send, to: reserved, under: 5s }
```

`${dye}` is a unique value generated for this run. Here it's used as the order id, so the test only ever matches its own data. `eventually` keeps polling until `expect` matches; add `interval: 1s` to poll at a fixed rate.

Save it as `order-reserves-stock.dye.yaml` and run it with `npx dye run order-reserves-stock.dye.yaml --env dev`. When it passes:

```text
✓ order reserves stock   run=8f2k1q  env=dev  9.8s
  send      put kinesis orders-in-dev        +0ms
  stored    dynamodb orders-dev              +410ms   ±250ms
  reserved  sns inventory-events-dev         +2.1s    Δ1.7s from stored
  stock     GET /skus/{id} (3 tries)         ~+8.9s   ±1s
  cleanup   sku deleted
```

When it fails:

```text
✗ order reserves stock   run=8f2k1q  env=dev  failed after 31.4s
  stuck between stored and reserved

  send      put kinesis orders-in-dev        +0ms
  stored    dynamodb orders-dev              +410ms   ±250ms
  reserved  sns inventory-events-dev         not reached within 30s
            tap live 3h12m · 214 messages seen · 0 matched $.body.orderId
            near miss: dye found at $.body.order.id in 1 message, check `correlate`
  cleanup   sku deleted
```

## The same test in TypeScript

Describe the pipeline once as a flow:

```ts
// e2e/flows/orders.ts
import { defineFlow } from 'dye-test'
import { kinesis, dynamodb, sns } from 'dye-test/aws'

export const orders = defineFlow('orders', {
  sources: {
    ordersIn: kinesis.stream(({ vars }) => `orders-in-${vars.stage}`),
  },
  checkpoints: {
    stored:   dynamodb.table(({ vars }) => `orders-${vars.stage}`, { key: ({ dye }) => ({ orderId: dye }) }),
    reserved: sns.topic(({ vars }) => `inventory-events-${vars.stage}`, { correlate: '$.body.orderId' }),
  },
})
```

Define fixtures by name, so a crashed run can still be cleaned up later:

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

Then write the test with any test runner:

```ts
// e2e/orders.test.ts
import { test, expect } from 'vitest'
import { dye } from 'dye-test'
import { orders } from './flows/orders'
import { sku } from './fixtures/sku'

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

If you generate API clients from an OpenAPI spec, pass them `run.fetch`. Their calls are then recorded in the trace, signed and marked like any other request:

```ts
const inventory = createClient<paths>({ baseUrl: run.vars.inventoryApi, fetch: run.fetch })
```

## Supported services

| | Send | Watch | Cleaned up afterwards |
| --- | --- | --- | --- |
| **Kinesis** | `PutRecord` | reads the stream directly, rate-limited | nothing (records can't be deleted) |
| **SNS** | `Publish` | through its subscribers' logs; or, where you allow it, a temporary queue of dye-test's own | dye-test's own queue and subscription, if any |
| **SQS** | `SendMessage` | through the logs of the Lambdas that read it; never by reading the queue | nothing (your service consumes them) |
| **EventBridge** | `PutEvents` | through the logs of its rules' targets | nothing |
| **S3** | `PutObject` | looks the object up | objects dye-test wrote |
| **DynamoDB** | `PutItem` | looks the item up | items dye-test wrote |
| **CloudWatch Logs** | | reads a log group for the dye | nothing |
| **HTTP** | any request | polls with `eventually` | through your fixture delete hooks |

For anything else, an `aws:` step can call any AWS SDK command.

Planned after the first release:

- calling API operations by OpenAPI `operationId` from YAML (next release)
- watching EventBridge buses directly, with a temporary rule
- CloudWatch Logs Live Tail, instead of polling
- dead-letter-queue checks
- DynamoDB Streams
- latency sampling across many runs
- OpenTelemetry export
- an Aurora Data API checkpoint

## How it works

- **Dyes.** Each run generates unique values and puts them in fields your pipeline already carries, such as `orderId`. You can choose the format (UUID, numeric and others) so the values pass your services' validation.
- **Nothing is created by default.** dye-test reads what it can and creates no infrastructure, unless an environment sets `createTaps: true`.
- **Reading.** Kinesis streams and CloudWatch log groups are read directly, from just before the run started, within a fixed rate so your own consumers aren't starved.
- **Watching through logs.** SNS topics, SQS queues and EventBridge buses can't be read without creating something (or, for a queue, without taking your service's messages). So dye-test finds who consumes them (Lambda subscribers, the Lambdas reading a queue, a bus's rule targets) and reads their logs, unwrapping each logged event back to the message that was published. The trace says when it does, and what that can't show.
- **Taps, if you allow them.** With `createTaps`, dye-test watches an SNS topic directly with a temporary `dyetest-*` queue subscribed to it, which it reuses between runs on the same machine.
- **Lookups.** DynamoDB items, S3 objects and API responses are polled.
- **Fixtures.** Each run creates the entities it asserts on through your own API and deletes them afterwards. There's no shared seed data, so concurrent runs don't collide.
- **Cleanup** runs in reverse order whether the test passed or failed. Everything is also written to a ledger, so `dye sweep` can finish the job after a crash.
- **Timing** uses the timestamps AWS assigns where they exist: Kinesis arrival time, SNS publish time, log lines' timestamps. Polled checkpoints and checkpoints seen through logs are marked approximate.

[Watching your pipeline](docs/guide/05-watching.md) covers each of these in detail, including how the AWS services involved behave.

## Getting started

```sh
npm install --save-dev dye-test@next
npx dye-test init         # set up config, an example scenario and .gitignore
npx dye login dev         # runs `aws sso login` for the dev environment
npx dye doctor            # checks credentials, account, resources, routes and permissions
npx dye run               # runs every *.dye.yaml scenario
```

Use `npx dye-test` for the very first command. The npm package called `dye` is a different project, so `npx dye` only works once dye-test is installed.

`init` reads your `~/.aws/config` and writes a `dye.config.ts` that maps environments to AWS accounts:

```ts
// dye.config.ts
import { defineConfig } from 'dye-test'

export default defineConfig({
  environments: {
    local: { region: 'us-east-1', localstack: true, createTaps: true,
             vars: { stage: 'local', inventoryApi: 'http://localhost:3001' } },
    dev:   { region: 'ap-southeast-2', accountId: '111111111111',
             vars: { stage: 'dev', inventoryApi: 'https://inventory.dev.example.internal' } },
  },
  allowedAccounts: ['111111111111'],   // production is simply never on this list
  apis: { inventory: { baseUrl: ({ vars }) => vars.inventoryApi as string } },
})
```

The config names accounts, not AWS profiles, because everyone names their profiles differently. dye-test finds the matching profile in each person's `~/.aws/config`.

Machine-local files (current environment, cleanup ledger, run reports) go in `.dye/`, which `init` adds to `.gitignore`.

For TypeScript tests under Vitest, `init` writes a separate project for end-to-end tests:

```ts
// vitest.e2e.config.ts
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['e2e/**/*.test.ts'],
    globalSetup: ['dye-test/vitest/setup'],  // one sign-in check, taps shared across workers
    testTimeout: 10 * 60_000,                // dye-test enforces its own, shorter timeouts
  },
})
```

[Getting started](docs/guide/02-getting-started.md) walks through a first scenario on LocalStack.

## Commands

| Command | What it does |
| --- | --- |
| `dye init` | Sets up dye-test in a project |
| `dye login [env]` | Signs in with `aws sso login` for an environment |
| `dye env`, `dye env use <name>` | Shows or switches the current environment, account and role |
| `dye run [paths]` | Runs YAML scenarios |
| `dye validate [paths]` | Checks scenarios without calling AWS |
| `dye doctor [paths]` | Checks an environment is ready: credentials, resources, how each checkpoint will be watched, permissions, APIs |
| `dye sweep` | Removes stale taps and finishes cleanup left by crashed runs |
| `dye tail <target>` | Prints messages from an SNS topic, Kinesis stream or log group as they arrive |

`dye tail` is the quickest way to see what's flowing through a pipeline, and to find the field your dye should go in.

## Environments and sign-in

- **Profiles.** dye-test finds the AWS profile for each environment's account in your `~/.aws/config`. With IAM Identity Center (SSO), one `npx dye login` covers every account you have access to. If you have several roles in one account, choose one in `.dye/local.json`.
- **Switching.** `npx dye env use staging` changes the default environment. Use `--env staging` or `DYE_ENV=staging` for a single command.
- **Account check.** Every run checks the account against your allowlist before it does anything else, and prints which account and role it's using.
- **Readiness.** An environment can define checks that must pass before any test runs, for example "the API reports the commit we just deployed". This stops CI from testing the previous version.

## CI

dye-test runs on GitHub Actions and GitLab CI. `npx dye init --ci github` or `--ci gitlab` writes a starting template.

- **Credentials:** an OIDC role (`configure-aws-credentials` on GitHub, `id_tokens` on GitLab) is picked up automatically.
- **Reports:** `--reporter junit` produces results both platforms can display. GitLab shows them in the merge request.
- **Private APIs:** tests can only call APIs the runner can reach. For private APIs, use runners inside your VPC.
- **Concurrency:** parallel pipelines don't interfere with each other.
- **Crashed jobs:** a scheduled `dye sweep` job cleans up after jobs that crashed.

## Permissions

Your services don't need any changes. The role that runs tests needs up to three levels of permission, each an example policy in [`docs/iam/`](docs/iam/), and `dye doctor` says which ones a project needs:

- **read** (`dye-test-read.json`): watching. Enough on its own for tests whose data goes in through your own API.
- **write** (`dye-test-write.json`): sending test data, and deleting exactly what dye-test wrote.
- **taps** (`dye-test-taps.json`): creating dye-test's own `dyetest-*` queues and subscriptions, only for environments with `createTaps`.

Tests also need network access from wherever they run to the APIs they call, for example over a VPN, or from CI runners inside the VPC. [Permissions and safety](docs/guide/06-permissions.md) has the details.

## What dye-test never does

- read from, purge or reconfigure your queues
- change topic policies, bucket notifications, stream settings, bus rules or any other configuration
- create anything at all, unless the environment sets `createTaps`; and then only `dyetest-*` resources tagged as its own
- delete data it didn't write, except through fixture delete hooks you provide
- touch an AWS account that isn't on your allowlist

## LocalStack

Set `localstack: true` on an environment. The endpoint defaults to `http://localhost:4566`, and `AWS_ENDPOINT_URL` overrides it. That's useful in CI, where LocalStack is often at another host (on GitLab, `http://localstack:4566`).

LocalStack images from 2026.03 onwards need an auth token; 4.x tags still run without one. `init` can write a docker-compose file pinned to a 4.x tag. Timings on LocalStack don't reflect AWS, and the trace says so.

## Platforms

dye-test needs Node.js 22 or later, and runs on Linux, macOS and Windows. On Windows, LocalStack runs in Docker Desktop or inside WSL2, reached at `http://localhost:4566` either way.

## How it compares

- **[AWS IATK](https://awslabs.github.io/aws-iatk)** is a Python framework (in public preview) with helpers for EventBridge and X-Ray traces.
- **[ServerlessSpy](https://www.npmjs.com/package/serverless-spy)** is a CDK construct you deploy into your stack, which streams events to your tests. dye-test deploys nothing.
- **[Tracetest](https://github.com/kubeshop/tracetest)** makes assertions on OpenTelemetry traces. It needs trace context to survive every hop, and a server.
- **Hand-rolled tests** are what dye-test is meant to replace.

## Documentation

- The [user guide](docs/guide/README.md): concepts, YAML and TypeScript tests, how each AWS service is watched, permissions, CI, cleanup, reading results and troubleshooting.
- The [specification](docs/SPEC.md): the full design, for people working on dye-test.
- For coding agents: `node_modules/dye-test/skills/dye-test/SKILL.md`.

## Contributing

Not open for contributions yet. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to work on it.

## Licence

MIT
