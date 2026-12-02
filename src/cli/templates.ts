// biome-ignore-all lint/suspicious/noTemplateCurlyInString: templates hold literal ${…} for YAML and TS.
// What `dye init` writes (spec §13.1). Plain functions of the answers, so tests can check each file,
// and docs/iam/dye-test-{read,write,taps}.json are this module's policies for the documentation account.

/** An environment as init builds it. */
export interface InitEnvironment {
  name: string
  region: string
  /** Real AWS. */
  accountId?: string
  /** LocalStack. */
  localstack?: boolean
  /** The role CI assumes, if a profile named one. */
  roleName?: string
}

export type InitStyle = 'typescript' | 'yaml'

/** The LocalStack image the templates pin: releases from 2026.03 onwards need an auth token. */
export const LOCALSTACK_IMAGE = 'localstack/localstack:4.14.0'

/** The account AWS documentation uses, standing in for the reader's in the example policy. */
export const EXAMPLE_ACCOUNT = '123456789012'

const q = (value: string) => `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`

function environmentLine(env: InitEnvironment): string {
  const parts = [`region: ${q(env.region)}`]
  // LocalStack is somewhere dye-test may create its own tap queues; real AWS isn't, until allowed.
  if (env.localstack) parts.push('localstack: true', 'createTaps: true')
  if (env.accountId) parts.push(`accountId: ${q(env.accountId)}`)
  parts.push(`vars: { stage: ${q(env.name)} }`)
  const key = /^[A-Za-z_$][\w$]*$/.test(env.name) ? env.name : q(env.name)
  return `    ${key}: { ${parts.join(', ')} },`
}

export function configTemplate(input: {
  environments: readonly InitEnvironment[]
  style: InitStyle
}): string {
  const { environments, style } = input
  const accounts = [
    ...new Set(environments.flatMap((env) => (env.accountId ? [env.accountId] : []))),
  ]
  const first = environments.find((env) => env.localstack) ?? environments[0]
  const lines = [
    "import { defineConfig } from 'dye-test'",
    '',
    '// dye-test settings for this project. Environment variables and .dye/local.json can override',
    '// the environment and AWS profile on one machine; everything else is shared through this file.',
    'export default defineConfig({',
    '  environments: {',
    ...environments.map(environmentLine),
    '  },',
    ...(first ? [`  defaultEnvironment: ${q(first.name)},`] : []),
    "  // Every real-AWS environment's account must be listed here too, so a copy-paste mistake in",
    "  // one place can't point a run at the wrong account.",
    `  allowedAccounts: [${accounts.map(q).join(', ')}],`,
    '  // HTTP APIs, as run.api.<name> in TypeScript and `api:` in YAML. Values can depend on vars:',
    '  // apis: { inventory: { baseUrl: ({ vars }) => `https://inventory.${vars.stage}.example.com` } },',
    ...(style === 'typescript'
      ? [
          "  // Modules that export flows (YAML's flow:, dye doctor) and fixtures (YAML's use:, dye sweep).",
          "  flows: ['e2e/flows/*.ts'],",
          "  fixtures: ['e2e/fixtures/*.ts'],",
        ]
      : []),
    "  scenarios: ['e2e/**/*.dye.yaml'],",
    '})',
    '',
  ]
  return lines.join('\n')
}

export function exampleScenarioTemplate(): string {
  return `# yaml-language-server: $schema=../node_modules/dye-test/schema/scenario.json
#
# An example scenario: it sends an order to a queue, then asks an API until the order shows up.
# Change the targets to your own, then: npx dye validate, npx dye doctor e2e, npx dye run e2e
#
# \${dye} is a value unique to each run, so the scenario only ever matches its own data.
name: example order is stored
tags: [example]
steps:
  - id: sent
    put: sqs://orders-in-\${vars.stage}
    body: { orderId: "\${dye}", sku: example-sku, qty: 1 }
  - id: stored
    eventually: GET https://orders.\${vars.stage}.example.com/orders/\${dye}
    expect: { status: 200, body: { orderId: "\${dye}" } }
`
}

export function vitestConfigTemplate(): string {
  return `import { defineConfig } from 'vitest/config'

// End-to-end tests with dye-test, kept apart from unit tests: npm run test:e2e
export default defineConfig({
  test: {
    include: ['e2e/**/*.test.ts'],
    // Signs in, checks the account and readiness once, and shares taps between workers.
    globalSetup: ['dye-test/vitest/setup'],
    // Longer than a run's timeout plus its cleanup, so dye-test's own timeouts apply.
    testTimeout: 600_000,
    hookTimeout: 600_000,
  },
})
`
}

export function localstackComposeTemplate(): string {
  return `# LocalStack for dye-test's local environment:
#   docker compose -f docker-compose.localstack.yml up -d --wait
# Pinned to a 4.x tag: LocalStack releases from 2026.03 onwards need an auth token.
services:
  localstack:
    image: ${LOCALSTACK_IMAGE}
    ports:
      - "127.0.0.1:4566:4566"
    environment:
      SERVICES: sts,sqs,sns,kinesis,s3,dynamodb
    healthcheck:
      test: ["CMD", "curl", "-sf", "http://localhost:4566/_localstack/health"]
      interval: 2s
      timeout: 2s
      retries: 30
`
}

function roleArn(env: InitEnvironment): string {
  return `arn:aws:iam::${env.accountId}:role/${env.roleName ?? 'dye-test'}`
}

export function githubWorkflowTemplate(env: InitEnvironment): string {
  const access = env.localstack
    ? `      - name: Start LocalStack
        run: docker compose -f docker-compose.localstack.yml up -d --wait`
    : `      # The role CI assumes: it needs the permissions in dye-test-read.json and dye-test-write.json.
      - uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: ${roleArn(env)}
          aws-region: ${env.region}`
  return `# End-to-end tests with dye-test.
name: e2e

on:
  push:
  workflow_dispatch:

permissions:
  id-token: write # OIDC, for AWS credentials
  contents: read

jobs:
  e2e:
    runs-on: ubuntu-latest
    # Longer than the scenarios' timeout plus cleanup.
    timeout-minutes: 30
    env:
      DYE_OWNER: ci
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
      - run: npm ci
${access}
      - run: npx dye run --env ${env.name} --reporter console --reporter junit
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: dye-runs
          path: .dye/runs/
`
}

export function gitlabCiTemplate(env: InitEnvironment): string {
  const access = env.localstack
    ? `  services:
    - name: ${LOCALSTACK_IMAGE}
      alias: localstack
  variables:
    DYE_OWNER: ci
    SERVICES: sts,sqs,sns,kinesis,s3,dynamodb
    AWS_ENDPOINT_URL: http://localstack:4566
  before_script:
    - npm ci`
    : `  variables:
    DYE_OWNER: ci
    # The role CI assumes: it needs the permissions in dye-test-read.json and dye-test-write.json.
    AWS_ROLE_ARN: ${roleArn(env)}
    AWS_REGION: ${env.region}
  id_tokens:
    AWS_ID_TOKEN:
      aud: sts.amazonaws.com
  before_script:
    - echo "$AWS_ID_TOKEN" > "$CI_BUILDS_DIR/aws-web-identity-token"
    - export AWS_WEB_IDENTITY_TOKEN_FILE="$CI_BUILDS_DIR/aws-web-identity-token"
    - npm ci`
  return `# End-to-end tests with dye-test.
dye-e2e:
  image: node:22
  # Longer than the scenarios' timeout plus cleanup.
  timeout: 30m
${access}
  script:
    - npx dye run --env ${env.name} --reporter console --reporter junit
  artifacts:
    when: always
    paths:
      - .dye/runs/
    reports:
      junit: .dye/runs/junit.xml
`
}

/**
 * The example IAM policy (spec §16.1), with resources in the given accounts. Narrow the wildcards
 * to the streams, topics, queues, buckets and tables your tests use.
 */
/** The three permission levels (spec §16.1); a role gets the ones its tests need. */
export const IAM_LEVELS = ['read', 'write', 'taps'] as const
export type IamLevel = (typeof IAM_LEVELS)[number]

/**
 * An example IAM policy for one permission level, for these accounts (spec §16.1). Each level is a
 * policy of its own, so a role attaches only what it needs:
 * - `read`: watching, with Kinesis reads, lookups, log checkpoints and the logs fallback;
 * - `write`: sending test data, and deleting what dye-test wrote;
 * - `taps`: creating dye-test's own `dyetest-*` queues and subscriptions (only with createTaps).
 */
export function iamPolicyTemplate(level: IamLevel, accounts: readonly string[]): string {
  const each = (arn: (account: string) => string) => {
    const arns = accounts.map(arn)
    return arns.length === 1 ? arns[0] : arns
  }
  const statement = (sid: string, action: string[], resource: unknown) => ({
    Sid: sid,
    Effect: 'Allow',
    Action: action,
    Resource: resource,
  })
  const streams = each((a) => `arn:aws:kinesis:*:${a}:stream/*`)
  const queues = each((a) => `arn:aws:sqs:*:${a}:*`)
  const topics = each((a) => `arn:aws:sns:*:${a}:*`)
  const buckets = ['arn:aws:s3:::*', 'arn:aws:s3:::*/*']
  const tables = each((a) => `arn:aws:dynamodb:*:${a}:table/*`)
  const statements = {
    read: [
      statement('AccountGuard', ['sts:GetCallerIdentity'], '*'),
      statement(
        'ReadStreams',
        [
          'kinesis:DescribeStreamSummary',
          'kinesis:ListShards',
          'kinesis:GetShardIterator',
          'kinesis:GetRecords',
        ],
        streams,
      ),
      statement('FindQueues', ['sqs:GetQueueUrl'], queues),
      statement('ReadTopics', ['sns:GetTopicAttributes', 'sns:ListSubscriptionsByTopic'], topics),
      statement(
        'ReadBuses',
        ['events:DescribeEventBus', 'events:ListRules', 'events:ListTargetsByRule'],
        each((a) => `arn:aws:events:*:${a}:*`),
      ),
      statement(
        'ReadLogs',
        ['logs:FilterLogEvents', 'logs:DescribeLogGroups'],
        each((a) => `arn:aws:logs:*:${a}:log-group:*`),
      ),
      // Which Lambda reads a queue, and where a function logs (spec §9.9).
      statement('FindQueueReaders', ['lambda:ListEventSourceMappings'], '*'),
      statement(
        'FindFunctionLogs',
        ['lambda:GetFunctionConfiguration'],
        each((a) => `arn:aws:lambda:*:${a}:function:*`),
      ),
      statement('LookUpObjects', ['s3:GetObject', 's3:ListBucket'], buckets),
      statement('LookUpItems', ['dynamodb:DescribeTable', 'dynamodb:GetItem'], tables),
      statement(
        'SignedHttp',
        ['execute-api:Invoke'],
        each((a) => `arn:aws:execute-api:*:${a}:*`),
      ),
      statement(
        'DecryptReads',
        ['kms:Decrypt'],
        each((a) => `arn:aws:kms:*:${a}:key/*`),
      ),
    ],
    write: [
      statement('PutRecords', ['kinesis:PutRecord'], streams),
      statement('SendMessages', ['sqs:GetQueueUrl', 'sqs:SendMessage'], queues),
      statement('PublishMessages', ['sns:Publish'], topics),
      statement(
        'PutEvents',
        ['events:PutEvents'],
        each((a) => `arn:aws:events:*:${a}:event-bus/*`),
      ),
      // Puts, and deleting exactly what was put (R6).
      statement(
        'PutAndDeleteObjects',
        ['s3:PutObject', 's3:DeleteObject', 's3:DeleteObjectVersion'],
        buckets,
      ),
      statement(
        'PutAndDeleteItems',
        ['dynamodb:DescribeTable', 'dynamodb:PutItem', 'dynamodb:DeleteItem'],
        tables,
      ),
      statement(
        'EncryptWrites',
        ['kms:GenerateDataKey'],
        each((a) => `arn:aws:kms:*:${a}:key/*`),
      ),
    ],
    taps: [
      statement(
        'TapQueues',
        [
          'sqs:CreateQueue',
          'sqs:DeleteQueue',
          'sqs:GetQueueUrl',
          'sqs:GetQueueAttributes',
          'sqs:ReceiveMessage',
          'sqs:DeleteMessage',
          'sqs:TagQueue',
          'sqs:ListQueueTags',
        ],
        each((a) => `arn:aws:sqs:*:${a}:dyetest-*`),
      ),
      statement('ListTapQueues', ['sqs:ListQueues'], '*'),
      statement(
        'TapSubscriptions',
        [
          'sns:Subscribe',
          'sns:Unsubscribe',
          'sns:GetSubscriptionAttributes',
          'sns:ConfirmSubscription',
          'sns:ListSubscriptionsByTopic',
        ],
        topics,
      ),
    ],
  }
  const policy = { Version: '2012-10-17', Statement: statements[level] }
  return `${JSON.stringify(policy, null, 2)}\n`
}
