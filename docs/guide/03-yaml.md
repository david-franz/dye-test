# 3. Writing YAML scenarios

A scenario is a test in a `.dye.yaml` file. `dye run` runs scenarios; `dye validate` checks them without calling AWS, reporting every problem with its line and column. For editor completion, put this first line in a scenario (adjust the path):

```yaml
# yaml-language-server: $schema=../node_modules/dye-test/schema/scenario.json
```

## The shape of a file

```yaml
name: order reserves stock     # required
description: optional text
tags: [smoke]                  # run only these with: dye run --tag smoke
environments: [local, dev]     # only run in these environments; skipped elsewhere
flow: orders                   # lets steps use the flow's names instead of targets
vars: { qty: 2 }               # defaults; the environment's vars and --var override them
dyes:                          # the first is the primary dye, ${dye}
  order: { format: uuid }
timeout: 5m                    # the whole run, cleanup excluded
defaults: { within: 30s }      # how long reach and eventually wait by default
fixtures: []                   # things the run creates for itself, below
steps: []                      # required
cleanup: []                    # extra teardown steps
assert: []                     # latency checks, below
```

Keys starting with `x-` are ignored, so they can hold YAML anchors for steps that repeat.

## Targets

A target names a resource by its scheme, with a name or an ARN:

| Target | Can be | Example |
| --- | --- | --- |
| `kinesis://<stream>` | source, checkpoint | `kinesis://orders-in-${vars.stage}` |
| `sqs://<queue>` | source, checkpoint (through logs) | `sqs://reservations-${vars.stage}` |
| `sns://<topic>` | source, checkpoint | `sns://inventory-events-${vars.stage}` |
| `eventbridge://<bus>` | source, checkpoint (through logs) | `eventbridge://orders`, or `eventbridge://default` |
| `s3://<bucket>/<key>` | source, checkpoint | `s3://uploads-${vars.stage}/incoming/${dye}.json` |
| `dynamodb://<table>` | source, checkpoint | `dynamodb://orders-${vars.stage}` |
| `logs://<log group>` | checkpoint | `logs:///aws/lambda/reserve-stock-${vars.stage}` |

A value without `://` is a name from the scenario's `flow`. [Watching your pipeline](05-watching.md) explains how each checkpoint is watched.

## Steps

Each step has one action, and can have an `id` (used in `${steps.<id>…}`, latency assertions and the trace), a `name` (a label for the trace) and `within` (how long to wait).

### `put`: send data in

```yaml
- id: send
  put: kinesis://orders-in-${vars.stage}
  body: { orderId: "${dye}", sku: "${fixtures.sku.id}", qty: 2 }
```

The payload is `body` (or `item` for DynamoDB, or `file` for an S3 object's content from a file next to the scenario). Objects are sent as JSON. Extra fields depend on the target:

| Target | Fields |
| --- | --- |
| Kinesis | `partitionKey` (default: the dye), `explicitHashKey`, `readback` (default true: reads the record back for AWS's arrival time) |
| SQS | `attributes`, `delay`; FIFO: `groupId` (default: the dye), `dedupId` |
| SNS | `attributes`, `subject`; FIFO: `groupId`, `dedupId` |
| EventBridge | `source` and `detailType` (both required: your rules match on them), `resources`; the body is the event's `detail` |
| S3 | `contentType`, `metadata`, `cleanup` |
| DynamoDB | `cleanup` |

dye-test never overwrites: an S3 put fails if the key exists, and a DynamoDB put fails if the item exists. What it wrote to S3 and DynamoDB is deleted when the run ends (`cleanup: false` keeps it).

### `reach`: wait for the dye

```yaml
- id: reserved
  reach: sns://inventory-events-${vars.stage}
  correlate: $.body.orderId
  match: { body: { type: StockReserved } }
  within: 30s
```

- **`correlate`** says where the dye is in each message, as a path: `$.body.orderId`, `$.attributes.correlationId`. It's required for SNS and Kinesis. For log groups, SQS and EventBridge it defaults to `contains`: the dye anywhere in the message.
- **`equals`** is the value to wait for. It defaults to `${dye}`; set it to follow another id, such as `${steps.reserved.body.reservationId}`.
- **`match`** is a pattern the message must also fit (below). A message with the dye that doesn't fit is a *near miss*: `reach` keeps waiting, and lists it if it times out.
- **`count`** waits for that many distinct messages; the step's result is then `{ items: [...] }`.
- **`key`** is the DynamoDB item's key, or the S3 object key when the target has none. `interval` sets a fixed poll interval for these.
- **`partitionKey`** (Kinesis) reads only the shard that key maps to.
- **`logs`** (SNS, SQS, EventBridge) names the log groups to watch it through, when dye-test can't find them itself.

### `never`: check the dye doesn't show up

```yaml
- never: sns://inventory-alerts-${vars.stage}
  correlate: $.body.orderId
  within: 5s
```

`never` passes when nothing matching appears within `within` (required). Its window starts at the beginning of the run, so a `never` late in a scenario still covers messages that arrived early. Pair every `never` with a `reach` on something that should arrive, so you know the watching works.

### `call` and `eventually`: your APIs

```yaml
- id: stock
  eventually: GET /skus/${fixtures.sku.id}
  api: inventory
  interval: 1s
  within: 2m
  expect: { status: 200, body: { stock: 3 } }
```

`call` makes one request (`call: POST /orders`, with `api`, `query`, `headers` and `body`) and checks `expect` once, if given. `eventually` repeats until `expect` matches: a request line like the one above, or a nested `call`, `aws` or `run` step:

```yaml
- eventually:
    aws: { service: dynamodb, command: GetItem, input: { TableName: "jobs", Key: { id: { S: "${dye}" } } } }
  expect: { output: { Item: { state: { S: DONE } } } }
```

With `interval`, attempts are that far apart; without it, they back off from 500 ms to 5 s. Attempts never overlap.

### `aws`, `run` and `sleep`

- **`aws`** calls any AWS SDK v3 command: `{ service, command, input }`. `service` is the client's name (`eventbridge` loads `@aws-sdk/client-eventbridge`; install it if dye-test doesn't bundle it). ARNs in `input` must be in an allowed account. This is the escape hatch, and isn't limited the way dye-test's own calls are, so use it with care.
- **`run`** calls a module next to the scenario (TypeScript works): its default export gets `(run, args)`, and `with:` gives the args.
- **`sleep: 2s`** waits. Prefer `reach` or `eventually`, which wait only as long as needed.

## Values: `${…}`

| Root | Value |
| --- | --- |
| `dye`, `dyes.<name>` | the run's dyes |
| `run.id`, `run.short` | the run id |
| `fixtures.<id>.<field>` | fixture data |
| `steps.<id>.<path>` | an earlier step's result: a `put` gives `{ id, at, meta }`, a `reach` the message it found |
| `vars.<name>` | the scenario's vars, then the environment's, then `--var` |
| `env.<NAME>` | an environment variable |
| `environment.name`, `.region`, `.accountId` | the environment |

A string that is exactly one `${…}` keeps the value's type, so `qty: "${vars.qty}"` is the number 2. `$${` gives a literal `${`. There's no logic: use a `run` step, or TypeScript.

Targets of `reach` and `never`, and their `correlate`, can only use `vars`, `env`, `environment`, `run`, `dye` and `dyes`, so dye-test can open its taps before the first fixture.

## Matching

`match` and `expect` are subset patterns: every key you give must match, and extra keys are ignored. Arrays must match element by element; scalars must be equal, with no conversion (`"3"` isn't `3`). An object whose only key starts with `$` is an operator:

| Operator | Matches when the value… |
| --- | --- |
| `$ne`, `$gt`, `$gte`, `$lt`, `$lte` | compares as stated |
| `$in: [a, b]` | is one of these |
| `$exists: true` | is present (`false`: absent) |
| `$regex: "^SKU-"` | matches the pattern |
| `$contains` | contains a matching element, or the substring |
| `$any: true` | is anything |

A literal key starting with `$` is written `$$key`.

## Fixtures

Fixtures are created before the steps, in order, and deleted after them, in reverse:

```yaml
fixtures:
  - id: sku                      # one written in TypeScript, from the config's fixtures
    use: sku
    with: { stock: 5 }
  - id: customer                 # or inline, with your API
    create:
      call: POST /customers
      api: crm
      body: { name: "${dye}" }
      expect: { status: 201 }
    data: { id: $.body.id }      # what to keep from the response
    delete:
      call: DELETE /customers/${fixtures.customer.id}
      api: crm
```

A delete that answers 404 or 410 counts as done. The delete is recorded in the ledger as soon as the fixture exists, so `dye sweep` can finish the job if the run crashes.

## Latency assertions

```yaml
assert:
  - latency: { from: send, to: reserved, under: 5s }       # fails the scenario
  - latency: { from: reserved, to: stock, warnOver: 10s }  # a warning only
```

`from` and `to` are step ids. Shared environments are noisy: keep `under` generous, and use `warnOver` for anything tight.

## Running scenarios

```sh
npx dye run                          # the config's scenarios (default **/*.dye.yaml)
npx dye run e2e/orders --tag smoke   # a directory, filtered by tag
npx dye run --env dev --var qty=3    # another environment, with a var
npx dye run --reporter junit         # also writes junit.xml for CI
```

Scenarios run four at a time (`--concurrency`), sharing one set of taps. `--bail` stops starting new ones after a failure; Ctrl-C stops them and still cleans up. Every run's JSON report goes to `.dye/runs/`.

To run scenarios inside Vitest, next to TypeScript tests, see [`yamlSuite`](04-typescript.md#yaml-scenarios-in-vitest).

Next: [Writing TypeScript tests](04-typescript.md).
