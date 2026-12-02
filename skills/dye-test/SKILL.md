---
name: dye-test
description: Write, run and debug dye-test end-to-end tests for event-driven AWS pipelines (Kinesis, SNS, SQS, EventBridge, S3, DynamoDB, CloudWatch Logs, HTTP APIs), in YAML scenarios (*.dye.yaml) or TypeScript (dye.run, defineFlow, defineFixture). Use when a project has dye.config.ts or *.dye.yaml files, or depends on dye-test, and the task is to add or change an end-to-end test, find out why one fails, check an environment with dye doctor, or report a dye-test problem.
---

# dye-test

dye-test puts uniquely marked data (a *dye*, a value unique to each run, usually used as a business id like `orderId`) into an AWS pipeline, waits for it at each *checkpoint* downstream, and reports which hop broke or was slow. It changes nothing in the services under test.

The full user guide ships with the package: `node_modules/dye-test/docs/guide/README.md`. Read the chapter for the task at hand rather than guessing; the most useful are `03-yaml.md`, `04-typescript.md`, `05-watching.md` and `09-reading-results.md`.

## Rules

These protect shared AWS environments. Follow them even if a test would pass more easily otherwise.

- **Never add an account to `allowedAccounts`, or an environment with a new `accountId`, without the user saying so.** Never add a production account at all.
- **Never set `createTaps: true` on a real-AWS environment without asking.** It lets dye-test create `dyetest-*` queues and subscriptions there. The user may not want that, or the role may not be allowed to. Without it, SNS, SQS and EventBridge checkpoints are watched through consumers' logs instead.
- **Don't use the `aws:` step, or SDK clients built from `run.aws.config`, to change resources in a shared environment.** They aren't limited the way dye-test's own calls are. Reading is fine; creating disposable resources is fine on LocalStack.
- **Don't change the services under test to make a test pass.** If a test fails because of a real bug, say so.
- **Never commit `.dye/`.** It holds machine-local state, reports with payloads, and ledgers.
- **Don't run `dye sweep --all-owners`** unless asked: it removes other people's resources.

## Start here in a project

1. Read `dye.config.ts`: the environments (`local` is usually LocalStack), `allowedAccounts`, `apis`, and the `flows`, `fixtures` and `scenarios` globs.
2. Read the existing flows and scenarios, to reuse their names and patterns.
3. `npx dye validate` checks every scenario's format without AWS or credentials.
4. `npx dye doctor --env <env> e2e` checks credentials, the account, every resource the scenarios use, how each checkpoint will be watched (directly or through which logs), and which permission levels are needed. It only reads.

Use `npx dye`, not a global install. `npx dye-test` also works.

## Writing a YAML scenario

```yaml
# yaml-language-server: $schema=../node_modules/dye-test/schema/scenario.json
name: order reserves stock
fixtures:
  - id: sku
    create: { call: POST /skus, api: inventory, body: { name: "${dye}", stock: 5 }, expect: { status: 201 } }
    data: { id: $.body.id }
    delete: { call: "DELETE /skus/${fixtures.sku.id}", api: inventory }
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
  - latency: { from: send, to: reserved, under: 10s }
```

- **Put the dye in a field every service copies forward**, usually the business id. If a later service only carries another id, take it from an earlier step: `equals: ${steps.reserved.body.reservationId}`.
- **Find the right `correlate` path** by looking at real messages: `npx dye tail <target> --paths --env <env>` prints every leaf path with its value; `--grep dye-` shows only test messages. Paths look like `$.body.orderId` or `$.attributes.correlationId`.
- **Targets:** `kinesis://`, `sqs://`, `sns://`, `eventbridge://`, `s3://bucket/key`, `dynamodb://`, `logs://<log group>`. A name without `://` is a flow name, and needs `flow:`.
- **Puts:** EventBridge puts need `source` and `detailType`, matching the bus's rules; the body becomes `detail`. dye-test never overwrites an existing S3 object or DynamoDB item, so put the dye in the key.
- **Create entities the test asserts on as fixtures**, never rely on shared seed data: concurrent runs would collide.
- **`eventually` should assert the full end state** ("stock is 3"), not a precondition.
- **Pair every `never` with a `reach`** on something that should arrive.
- Use `${vars.*}` for anything that differs by environment. Targets of `reach` and `never` can only use `vars`, `env`, `environment`, `run`, `dye` and `dyes`.

## Choosing checkpoints

From most to least direct, preferring what creates nothing:

1. **Kinesis streams, DynamoDB items, S3 objects, your APIs.** Read directly; exact or near-exact times.
2. **`logs://<group>`**: a service logged the dye. `correlate` defaults to `contains` (anywhere in the line).
3. **SNS, SQS and EventBridge** where `createTaps` is off (the default on real AWS): watched through their consumers' logs, found automatically. They show a consumer received the message, not the resource itself; `match` only works if the consumer logs its whole event; `never` is always inconclusive; times are approximate. If `doctor` says no consumer's logs were found, name them with `logs: /aws/lambda/<function>` on the checkpoint.
4. **SNS with `createTaps`**: a temporary queue on the topic; exact. Only where the user allows it.

dye-test never reads an application's SQS queue.

## Writing a TypeScript test

```ts
import { expect, test } from 'vitest'
import { defineFlow, dye } from 'dye-test'
import { dynamodb, kinesis, sns } from 'dye-test/aws'

const orders = defineFlow('orders', {
  sources: { ordersIn: kinesis.stream(({ vars }) => `orders-in-${vars.stage}`) },
  checkpoints: {
    stored: dynamodb.table(({ vars }) => `orders-${vars.stage}`, { key: ({ dye }) => ({ orderId: dye }) }),
    reserved: sns.topic(({ vars }) => `inventory-events-${vars.stage}`, { correlate: '$.body.orderId' }),
  },
})

test('order reserves stock', () =>
  dye.run(orders, async (run) => {
    await run.put('ordersIn', { orderId: run.dye, qty: 2 })
    await run.reach('stored')
    await run.reach('reserved', { match: { body: { type: 'StockReserved' } } })
  }))
```

- Fixtures (`defineFixture`) return plain JSON and delete from that data alone, so `dye sweep` can replay them after a crash.
- A checkpoint not in the flow needs `await run.tap(checkpoint)` before the put that triggers it.
- Vitest needs `globalSetup: ['dye-test/vitest/setup']` and a long `testTimeout` (10 minutes); dye-test enforces its own shorter timeouts. `yamlSuite()` from `dye-test/vitest` runs YAML scenarios as Vitest tests.

## Running

```sh
npx dye run e2e/orders.dye.yaml --env dev
npx dye run --tag smoke --reporter junit
npx dye sweep --dry-run          # what crashed runs left behind
```

Exit codes: 0 passed; 1 a scenario failed; 2 a usage, config or scenario error (nothing ran); 3 credentials or the account guard; 4 a readiness check; 130 interrupted.

## Reading a failure

- **`stuck between X and Y`**: the dye reached X and not Y. Look at the hop between them.
- **`near miss: dye found at $.body.order.id`**: `correlate` points at the wrong path.
- **`near miss: … matched … but not match: body.type: expected A, got B`**: the dye arrived in a message that doesn't fit `match`; another event type, or a real bug.
- **`silent tap: no messages during the window`**: nothing arrived at all; check the upstream service, permissions, or that the right consumer's logs are being read.
- **`(via logs)`** in a label: the checkpoint was watched through a consumer's logs; the line under it says which.
- **`… was denied on …`**: a missing IAM permission, named in the message. The example policies are in `node_modules/dye-test/docs/iam/` and the repo's `docs/iam/`; `doctor` says which levels are needed.

`DYE_LOG=debug` logs every AWS command dye-test sends. `.dye/runs/<run id>.json` holds the full report.

## Reporting a dye-test problem

If dye-test itself seems wrong (not the system under test), collect this for the user to pass on:

1. the scenario or test, with sensitive names changed, and the exact command;
2. the console output with the trace;
3. the run's report from `.dye/runs/`, made with `report: { payloads: 'none' }` in the config if message bodies shouldn't leave the environment;
4. `DYE_LOG=debug` output, if it's about AWS calls or watching;
5. `npx dye doctor` output;
6. `npx dye --version`, `node --version` and the platform.
