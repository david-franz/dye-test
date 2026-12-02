# 6. Permissions and safety

dye-test runs in shared environments, next to other people's tests and real traffic. This chapter covers what it may do there, what it never does, and the permissions it needs.

## The account guard

Before any other AWS call, dye-test asks AWS which account it's using (`sts:GetCallerIdentity`), and refuses to go on unless:

- for a real-AWS environment, the account is the environment's `accountId` **and** is in `allowedAccounts`. Having to list it twice means a copy-paste mistake in one place can't point a run at the wrong account. Leave production out of `allowedAccounts`, and dye-test can never touch it;
- for LocalStack, it's LocalStack's account (`000000000000`).

Every ARN a test uses must be in an allowed account too, and every S3 request tells S3 which account must own the bucket. Every command prints the account, role and region it's using:

```text
dye  env=dev  account=111111111111  role=TestRunner  via=profile:acme-dev (detected)  region=ap-southeast-2
```

## Creating nothing: `createTaps`

By default dye-test creates no infrastructure at all. It sends test data and reads what it can, and watches SNS topics, SQS queues and EventBridge buses through their consumers' logs ([Watching your pipeline](05-watching.md)).

An environment can allow dye-test to create its own tap resources:

```ts
environments: {
  local:   { region: 'us-east-1', localstack: true, createTaps: true },
  sandbox: { region: 'ap-southeast-2', accountId: '333333333333', createTaps: true },
  dev:     { region: 'ap-southeast-2', accountId: '111111111111' },   // creates nothing
}
```

With `createTaps`, it may create SQS queues named `dyetest-*`, tagged `dye-test:managed=true`, and subscribe them to the topics it watches. That's all. Without it, its AWS clients refuse those commands before a request is even built, whatever asks for them (hard rule R9).

## What dye-test never does

These are hard rules. Each has an automated test, and dye-test's AWS clients only send commands on a fixed list per service, so most are also enforced at runtime.

- **R1.** No AWS call before the account guard passes, other than the guard's own.
- **R2.** No writes in an account that isn't allowed.
- **R3.** Never receive from, purge, delete from or change a queue dye-test didn't create.
- **R4.** Never change the configuration of your resources: topic and queue policies and attributes, bucket notifications and policies, stream settings, table settings, bus rules. The one change it may make, with `createTaps`, is adding its own subscription to a topic, which doesn't change delivery to anyone else.
- **R5.** Only create resources named `dyetest-*` and tagged as its own, and only delete those.
- **R6.** Only delete data it wrote itself: by exact key and version, or through a fixture delete hook you wrote.
- **R7.** Keep Kinesis reads within a fixed budget.
- **R8.** Sweep never removes other people's resources unless told to, and then only old ones.
- **R9.** Create nothing in an environment without `createTaps`.

The `aws:` escape hatch in YAML, and SDK clients you build yourself from `run.aws.config`, aren't limited this way. The account guard still applies to them.

## Permission levels

The role that runs tests needs up to three levels of permission. Each is an example policy in `docs/iam/` (for the placeholder account `123456789012`); `dye init` writes `read` and `write` with your account ids, and `dye doctor` says which levels a project needs:

```text
permissions: read, write (example policies in docs/iam: dye-test-read.json, dye-test-write.json)
```

| Level | Lets dye-test | File |
| --- | --- | --- |
| **read** | check the account; read Kinesis streams and log groups; look up DynamoDB items and S3 objects; find a topic's, queue's or bus's consumers and their log groups; call signed APIs | `dye-test-read.json` |
| **write** | send test data to Kinesis, SQS, SNS, EventBridge, S3 and DynamoDB, and delete exactly what it wrote | `dye-test-write.json` |
| **taps** | create, use and delete its own `dyetest-*` queues and their subscriptions (only for `createTaps`) | `dye-test-taps.json` |

**Read only** is enough for tests whose data goes in through your own API, such as `POST /orders` with the dye as the order reference: no AWS write permission at all. Most teams use **read and write**. **Taps** is only for environments where you've chosen to allow them.

The examples use wildcards within each account. Narrow the resources to the streams, topics, tables and log groups your tests use.

<details>
<summary><strong>How this works in AWS: IAM, KMS and other accounts</strong></summary>

An IAM policy attached to the test role (or an SSO permission set) says which actions it may take on which resources. Some actions can't be limited to a resource: `lambda:ListEventSourceMappings` and `sqs:ListQueues` need `"Resource": "*"`.

Resources encrypted with a customer-managed KMS key also need the key's permission: `kms:GenerateDataKey` to write (in `write`) and `kms:Decrypt` to read (in `read`). The key's own policy must allow the role too.

A resource in another account needs that account's resource policy to allow the role as well: a topic policy for subscribing to a topic, a queue policy for sending to a queue. Logs in another account (a central logging account) can't be read in 0.1.

</details>

## What your services need

Nothing. dye-test deploys nothing into your stack and changes no code or configuration. What it needs is the role above, and network access from wherever tests run to the APIs they call: a VPN from a laptop, or CI runners inside the VPC.

Next: [Environments, sign-in and CI](07-environments-and-ci.md).
