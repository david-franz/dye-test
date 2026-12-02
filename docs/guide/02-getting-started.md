# 2. Getting started

This chapter sets up dye-test in a project and runs a first scenario against LocalStack, an AWS emulator that runs on your machine. Nothing here touches a real AWS account.

## What you need

- **Node.js 22 or later**, on Linux, macOS or Windows.
- **Docker**, for LocalStack. On Windows, Docker Desktop, or Docker inside WSL2.
- For real AWS later: the **AWS CLI v2**, with your profiles set up (`aws configure sso`).

## Install

dye-test is in alpha, published under npm's `next` tag:

```sh
npm install --save-dev dye-test@next
```

It installs two names for one command, `dye` and `dye-test`. Use `npx dye-test` for the very first command: the npm package called `dye` is a different project, so `npx dye` only works once dye-test is installed in the project.

## Set up the project

```sh
npx dye-test init
```

`init` asks a few questions (`--yes` takes every default) and writes:

- **`dye.config.ts`**: your environments, such as `local` for LocalStack and `dev` for a real account, the accounts dye-test may use, and your APIs.
- **`e2e/example.dye.yaml`**: an example scenario.
- **`.gitignore`**: adds `.dye/`, where machine-local files go (the current environment, run reports, the cleanup ledger).
- Optionally `docker-compose.localstack.yml`, a CI template (`--ci github` or `--ci gitlab`), and example IAM policies with your account ids.

For real AWS, `init` reads your `~/.aws/config` and offers an environment for each account your profiles can reach. It only adds the accounts you name, so `--yes` never adds one.

A config for LocalStack and one dev account looks like this:

```ts
// dye.config.ts
import { defineConfig } from 'dye-test'

export default defineConfig({
  environments: {
    local: { region: 'us-east-1', localstack: true, createTaps: true, vars: { stage: 'local' } },
    dev: { region: 'ap-southeast-2', accountId: '111111111111', vars: { stage: 'dev' } },
  },
  defaultEnvironment: 'local',
  allowedAccounts: ['111111111111'],
  apis: { inventory: { baseUrl: ({ vars }) => `https://inventory.${vars.stage}.example.com` } },
})
```

`createTaps: true` lets dye-test create its own temporary queues on LocalStack. Real-AWS environments leave it off by default, so dye-test creates nothing there. [Watching your pipeline](05-watching.md) explains what that changes.

## Start LocalStack

```sh
docker compose -f docker-compose.localstack.yml up -d --wait
```

The compose file pins LocalStack to a 4.x version: releases from 2026.03 onwards need an auth token. dye-test finds LocalStack at `http://localhost:4566`, or wherever `AWS_ENDPOINT_URL` points.

On Windows, LocalStack can run in WSL2. WSL2 forwards `localhost`, so a Windows shell reaches it at `http://localhost:4566` too.

## A first scenario

This scenario sends an order to a Kinesis stream and waits for it to come back out of the stream. It makes the stream with an `aws` step and deletes it afterwards, so it needs nothing set up in advance:

```yaml
# e2e/first.dye.yaml
name: first scenario
steps:
  - id: stream
    aws: { service: kinesis, command: CreateStream, input: { StreamName: "orders-${run.short}", ShardCount: 1 } }
  - id: ready
    eventually:
      aws: { service: kinesis, command: DescribeStreamSummary, input: { StreamName: "orders-${run.short}" } }
    expect: { output: { StreamDescriptionSummary: { StreamStatus: ACTIVE } } }
  - id: sent
    put: kinesis://orders-${run.short}
    body: { orderId: "${dye}", sku: example, qty: 1 }
  - id: seen
    reach: kinesis://orders-${run.short}
    correlate: $.body.orderId
cleanup:
  - aws: { service: kinesis, command: DeleteStream, input: { StreamName: "orders-${run.short}" } }
```

Check it, then run it:

```sh
npx dye validate          # checks every scenario's format, with no AWS calls
npx dye run e2e/first.dye.yaml
```

A passing run prints its trace (this is LocalStack, so the times mean little):

```text
dye  env=local  account=000000000000  role=root  via=localstack  region=us-east-1

✓ first scenario   run=kzd4bb  env=local  627ms
  LocalStack: timings don’t reflect AWS

  stream    aws kinesis CreateStream                  ~-587ms
  ready     aws kinesis DescribeStreamSummary (2 tries)  ~-47ms   ±516ms
  sent      put kinesis orders-kzd4bb                 +0ms
  seen      kinesis orders-kzd4bb                     +0ms
  cleanup1  aws kinesis DeleteStream                  ~+22ms
  cleanup   cleanup1

1 scenario: 1 passed in 632ms
reports: .dye/runs
```

`${dye}` is the run's dye, and `${run.short}` its short id, so every run gets its own stream. The `aws` steps use dye-test's escape hatch, which can call any AWS SDK command; real tests normally use resources that already exist.

## Check an environment before testing it

```sh
npx dye doctor            # credentials, account, APIs, and every resource your flows use
npx dye doctor e2e        # also every resource the scenarios in e2e/ use
```

`doctor` makes only read-only calls. It also says how each checkpoint will be watched, and which permission levels the project needs.

## Next

- Write real scenarios: [Writing YAML scenarios](03-yaml.md), or tests in TypeScript: [Writing TypeScript tests](04-typescript.md).
- Point it at a real account: [Environments, sign-in and CI](07-environments-and-ci.md), after reading [Permissions and safety](06-permissions.md).
