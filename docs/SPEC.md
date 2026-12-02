# dye-test specification

> **Status:** implemented through M5 (0.1.0 alpha) · updated 2026-12-02. Real-AWS proof is M6.
> **Scope:** the first public release (0.1.0). Anything marked *later* is out of scope for it.
> **Readers:** people implementing dye-test. [README.md](../README.md) is the user-facing overview, and the [user guide](guide/README.md) explains how to use it.
> **(verify)** marks something to confirm against AWS or tool behaviour during implementation.

## Contents

1. [Purpose](#1-purpose)
2. [Vocabulary](#2-vocabulary)
3. [Architecture](#3-architecture)
4. [Configuration](#4-configuration)
5. [Credentials and the account guard](#5-credentials-and-the-account-guard)
6. [Runs, ids and dyes](#6-runs-ids-and-dyes)
7. [TypeScript API](#7-typescript-api)
8. [YAML scenarios](#8-yaml-scenarios)
9. [Observation: taps and lookups](#9-observation-taps-and-lookups)
10. [Trace and timing](#10-trace-and-timing)
11. [Cleanup, ledger and sweep](#11-cleanup-ledger-and-sweep)
12. [Concurrency](#12-concurrency)
13. [CLI](#13-cli)
14. [Reporting](#14-reporting)
15. [Adapter interface](#15-adapter-interface)
16. [Environment prerequisites and CI](#16-environment-prerequisites-and-ci)
17. [Defaults](#17-defaults)
18. [Testing dye-test](#18-testing-dye-test)
19. [Milestones](#19-milestones)
20. [Open questions](#20-open-questions)
21. [Decision log](#21-decision-log)

---

## 1. Purpose

### 1.1 Problem

Event-driven systems on AWS are chains of asynchronous hops. Unit tests and mocks can't show whether the chain works, because IAM, subscriptions, filter policies, serialisation and timing only show up when the real services are connected. Teams hand-roll end-to-end tests that put a message in, sleep or poll, call an API, assert, and delete what they can. Those tests usually handle one input type, collide when run concurrently, leak data when they fail, and time out without saying which hop broke or which was slow.

The examples in this spec use this reference pipeline:

```text
orders-in (Kinesis)
  → ingest Lambda → orders (DynamoDB) + order-events (SNS)
  → order-events → reservations (SQS) → reserve Lambda → Inventory API
  → Inventory API writes its own DB; transactional outbox → inventory-events (SNS)
  → inventory-events → fulfilment (SQS) → fulfilment service (ECS) → Fulfilment API   ← final assertion
```

### 1.2 Goals

In priority order. Where two goals conflict, the earlier one wins.

1. **Zero changes to the system under test.** No code changes, nothing deployed into the stack and no changes to resource configuration. dye-test only uses what an environment already exposes.
2. **Safe in shared environments.**
   - Concurrent runs don't interfere, whether on one machine, several machines or by different people.
   - It refuses to run against accounts that aren't explicitly allowed.
   - It creates nothing in an environment unless that environment allows it (`createTaps`).
   - It cleans up after itself, including after crashes.
3. **Says where it broke.** A failure names the last checkpoint reached and the first one missed, with evidence.
4. **Records per-hop timing**, using timestamps AWS assigns where they exist.
5. **Tests in TypeScript or YAML, with the same behaviour.** YAML is for quick, temporary tests and for teams that don't write TypeScript.
6. **Quick to start.** From install to a first passing test in about 15 minutes, using existing AWS SSO sign-in.
7. **Runs anywhere.** Works with any test runner (Vitest, Jest, `node:test`) and from a CLI, against real AWS and LocalStack.

### 1.3 Non-goals

- Provisioning infrastructure, stacks or databases. That is a CI concern; dye-test is given endpoints.
- Covering every AWS service. Services are modelled by role, and an escape hatch covers the rest (§8.2).
- Load testing. Latency sampling over many runs is *later*.
- Replacing unit tests, contract tests or UI tests.
- Deleting data deep inside services. dye-test only removes what it wrote directly, or what a fixture's delete hook removes.

### 1.4 Hard rules

These are invariants. Each one needs an automated test (§18). Rules R3–R5 are also enforced at runtime by a middleware on every SDK client dye-test creates. The middleware only lets through an allowlist of commands per service, optionally checking a command's input (for example, only queues named `dyetest-*`), and throws on anything else before a request is built. The user's own `aws` escape-hatch steps aren't covered by that middleware, but the account guard still applies to them.

- **R1.** No AWS call other than `sts:GetCallerIdentity` before the account guard passes (§5.3).
- **R2.** Never write to a resource in an account that isn't allowed.
- **R3.** Never receive from, purge, delete from or change attributes of a queue dye-test didn't create. An SQS checkpoint is only ever seen through the logs of the Lambdas that read the queue (§9.9).
- **R4.** Never change the configuration of an application resource. That covers:
  - topic attributes and policies;
  - queue attributes and policies;
  - bucket notifications, policies and lifecycle rules;
  - stream settings and registered consumers;
  - table settings.

  The one allowed change is adding a subscription that dye-test owns to an existing topic. That doesn't change delivery to the topic's other subscribers.
- **R5.** Only create resources named `dyetest-*` and tagged `dye-test:managed=true`. Only delete such resources, plus subscriptions whose endpoint is such a queue.
- **R6.** Only delete application data dye-test wrote itself, either by exact key (and version) or through a registered fixture delete hook.
- **R7.** Keep reads on shared Kinesis streams within a fixed budget (§9.4).
- **R8.** Sweep never removes another owner's resources unless explicitly told to, and then only resources older than a threshold.
- **R9.** Create nothing in an environment that doesn't set `createTaps: true`: no queues, subscriptions or rules. Taps that would create resources refuse to open there, and the session's clients refuse the commands that create them (`sqs:CreateQueue`, `sqs:TagQueue`, `sns:Subscribe`, `sns:ConfirmSubscription`), whatever asks. Sending test data to sources is still allowed; it creates data, not infrastructure.

---

## 2. Vocabulary

| Term | Meaning |
| --- | --- |
| **Run** | One execution of a test. Has a globally unique run id. |
| **Dye** | A unique value generated per run and placed in a field that survives the pipeline, usually an existing business id such as `orderId`. Everything is matched on it. A run has a primary dye and can create more. |
| **Source** | A place data is injected (`put`). |
| **Checkpoint** | A place where dye-test checks that the dye arrived (`reach`) or didn't (`never`). A checkpoint is either a tap or a lookup. |
| **Tap** | A read-only observer that dye-test owns. Examples: a temporary SQS queue subscribed to an application SNS topic, or a reader on a Kinesis shard. |
| **Lookup** | A checkpoint checked by polling for a key: a DynamoDB item, an S3 object or an HTTP response. |
| **Observation** | What a checkpoint saw: payload, attributes, metadata and timestamp. |
| **Fixture** | An entity a run creates for itself through the system's own API (for example a SKU with stock 5) and deletes afterwards. |
| **Flow** | A named, reusable set of sources and checkpoints describing one pipeline. Optional. |
| **Scenario** | A test written in YAML. |
| **Trace** | The per-run record of steps and checkpoints, with timestamps. |
| **Tap host** | The component that owns taps and buffers observations, inside a test process or the broker. |
| **Broker** | A tap host shared by all worker processes of one test-runner invocation. |
| **Ledger** | A durable record of what a run created, so its cleanup can be replayed after a crash. |
| **Sweep** | Deleting stale dye-test resources and replaying cleanups for runs that died. |

---

## 3. Architecture

### 3.1 Package

dye-test is one npm package, `dye-test`, licensed MIT. It requires Node.js 22 or later, and runs on Linux, macOS and Windows (natively, or in WSL). It is ESM-first, and also ships a CommonJS build for Jest setups that compile to CommonJS.

| Import | Contents |
| --- | --- |
| `dye-test` | `defineConfig`, `defineFlow`, `defineFixture`, `dye`, types and errors. The core behind it is cloud-neutral; this entry wires in the AWS credential provider and account guard. |
| `dye-test/aws` | Adapter factories: `kinesis`, `sns`, `sqs`, `s3`, `dynamodb`, `eventbridge`, `logs`. |
| `dye-test/vitest` | `yamlSuite()` (§7.11). Vitest is an optional peer dependency (3.2 or later), needed only for this import and `dye-test/vitest/setup`. |
| `dye-test/vitest/setup` | Vitest `globalSetup` module (§7.11). |
| `dye-test/jest/setup`, `dye-test/jest/teardown` | Jest `globalSetup` and `globalTeardown` modules. |
| `dye-test/schema/scenario.json` | The JSON Schema for YAML scenarios (§8.6). |
| bins `dye` and `dye-test` | The CLI (§13). Both names run the same thing. |
| `docs/guide/`, `docs/iam/`, `skills/dye-test/SKILL.md` | Shipped with the package: the user guide, the example IAM policies (§16.1), and a skill for coding agents working in a project that uses dye-test. |

The CLI is called `dye` throughout this spec. One catch: the npm package named `dye` belongs to someone else. So `npx dye …` *before* dye-test is installed would fetch the wrong package. First-run instructions therefore use `npx dye-test init`. Once dye-test is installed locally, `npx dye` resolves to it.

Code in `src/core` must not import any `@aws-sdk/*` package; a lint rule enforces this. Core defines the interfaces it needs (credentials, identity check, request signing), `src/aws` implements them, and `src/index.ts` wires the two together. That keeps a later split into `@dye-test/core` and `@dye-test/aws` mechanical, and leaves room for non-AWS adapters (Kafka, other clouds) *later*.

### 3.2 Components

```text
 YAML scenario ──► YAML interpreter ──┐
                                      ├──► run context (§7) ──► source + lookup adapters ──► AWS / HTTP
 TypeScript test ─────────────────────┘          │
                                                 ├──► tap host / broker (§9) ──► taps ──► AWS
                                                 ├──► cleanup registry + ledger (§11)
                                                 └──► trace (§10) ──► reporters (§14)

 config → environment → credentials → account guard (§4, §5) feed everything above
```

The **run context API is the shared layer**. YAML is interpreted into calls on it, and there is no separate serialisable model that the TypeScript API compiles to. The reason is that TypeScript tests use closures, fixtures with arbitrary code, and `expect`; forcing them into data would weaken the TypeScript API.

### 3.3 Dependencies

Keep the list short.

- **AWS SDK v3:**
  - clients: `client-kinesis`, `client-sqs`, `client-sns`, `client-s3`, `client-dynamodb` (with `lib-dynamodb`), `client-eventbridge`, `client-cloudwatch-logs` and `client-sts`;
  - `@aws-sdk/credential-providers`;
  - `@smithy/signature-v4`, for signed HTTP requests.
- **Other libraries:**
  - `yaml`, which keeps source positions for error messages;
  - `zod` v4, which validates config and scenarios and generates the JSON Schema;
  - `jiti`, which loads `dye.config.ts`;
  - `commander` and `picocolors`.
- **Built-ins:** HTTP uses Node's built-in `fetch`, and UUIDs come from `node:crypto`. ULIDs are implemented in-house.
- **Tooling:** TypeScript in strict mode, tsdown (tsup's maintained successor), Vitest, Biome, Changesets and GitHub Actions. Use npm. `npm run build` also checks the package exports with publint and attw.

### 3.4 Repository layout

```text
src/core/          config, environments, run context, dyes, durations, paths, matchers, trace,
                   cleanup, fixtures, ledger, tap host, broker, reporting, errors
src/http/          HTTP client, request-signing hook
src/aws/           credentials, guard, command allowlist middleware, resource resolution,
                   kinesis/, sns/, sqs/, s3/, dynamodb/, aws-step (escape hatch)
src/yaml/          schema, loader, interpolation, interpreter
src/cli/
src/integrations/  vitest/, jest/
test/unit/         no network
test/integration/  LocalStack
test/e2e/          real AWS sandbox, against the reference stack
examples/reference-stack/   CDK app of the reference pipeline (§1.1)
examples/scenarios/
docs/              SPEC.md, iam/
```

---

## 4. Configuration

### 4.1 Where configuration lives

| Where | Committed | Holds |
| --- | --- | --- |
| `dye.config.{ts,mts,js,mjs}` at the project root | yes | The team's shared setup: environments, account ids, APIs, flows, fixtures, defaults. |
| `.dye/` next to the config file | no (gitignore the whole folder) | Machine-local files: `state.json` (current environment), `local.json` (personal overrides, §4.3), `ledger/`, `runs/` (reports). |
| `~/.aws/config` | n/a | The AWS profiles dye-test detects (§5.1). This is the only machine-wide configuration dye-test reads. |
| `<user cache dir>/dye-test/` | n/a | Internal tap lock files, in `locks/` (§9.3). They are machine-wide, not per project, because tap queue names are per owner, host and topic, not per repo. Users never edit them. `DYE_CACHE_DIR` moves the directory. |

There is no user-wide dye-test config file in 0.1. Profile detection covers the main personal setting, and environment variables in a shell profile (`DYE_OWNER`, `DYE_PROFILE`) cover settings a person wants in every repo. A user-wide file can be added later without breaking anything.

- **Finding the config:** search upward from the working directory, or use `--config` / `DYE_CONFIG`. TypeScript config files are loaded with jiti.
- **Validation:** the config is validated with zod at load time, and errors name the offending field.
- **Caching:** the config is loaded once per process and cached.

### 4.2 Shape

```ts
type Duration = string | number            // '500ms' | '10s' | '2m' | '1h' | '1m30s' | milliseconds
type EnvValue<T> = T | ((ctx: { environment: EnvInfo; vars: Vars }) => T)

interface DyeConfig {
  environments: Record<string, EnvironmentConfig>
  defaultEnvironment?: string
  allowedAccounts: string[]                // every real-AWS environment's accountId must be listed
  apis?: Record<string, ApiConfig>         // HTTP APIs, available as run.api.<name> and `api:` in YAML
  flows?: string[]                         // globs of modules exporting flows (for YAML `flow:` and doctor)
  fixtures?: string[]                      // globs of modules exporting fixtures (for YAML `use:` and sweep)
  scenarios?: string[]                     // default globs for `dye run` (default: **/*.dye.yaml, excluding node_modules)
  dye?: DyeSpec                            // default dye format (§6)
  defaults?: { within?: Duration; interval?: Duration; timeout?: Duration; cleanupTimeout?: Duration }
  taps?: { warmup?: Duration; maxIdle?: Duration; kinesisPollInterval?: Duration; logsPollInterval?: Duration }
  ledger?: { s3?: { bucket: string; prefix?: string } }    // local ledger is always on
  sweep?: { auto?: 'taps' | 'all' | 'off'; maxAge?: Duration }
  cleanupFailures?: 'warn' | 'fail'
  marker?: boolean                         // add the dye-test-run marker to injected data (§7.3)
  report?: { dir?: string; payloads?: 'matched' | 'none' }
}

interface EnvironmentConfig {
  region: string
  accountId?: string                       // required for real AWS
  role?: string                            // preferred role name when several profiles match the account (§5.1)
  profile?: string                         // preferred profile name, if the team standardises names (§5.1)
  localstack?: boolean | { endpoint?: string }   // endpoint: this, else AWS_ENDPOINT_URL, else http://localhost:4566
  endpoint?: string                        // other emulators
  vars?: Vars                              // free-form values: ${vars.stage}, ctx.vars.stage
  ready?: ReadyCheck[]                     // readiness gate (§4.5)
  createTaps?: boolean                     // let dye-test create its own tap resources here (R9); default false
}

interface ApiConfig {
  baseUrl: EnvValue<string>
  headers?: EnvValue<Record<string, string>> | (() => Promise<Record<string, string>>)
  sigv4?: boolean | { service?: string; region?: string }  // sign with the environment's credentials
  timeout?: Duration
  // reserved for 0.2: openapi?: string    // path or URL of an OpenAPI document (§8.2)
}

type ReadyCheck = {
  name: string
  within?: Duration                        // default 10m
  interval?: Duration                      // default 5s, fixed
} & (
  | { call: string; api?: string; headers?: Record<string, string>; expect: Matcher }   // 'GET /version'
  | { check: (ctx: FixtureContext) => Promise<void> }                                   // throws until ready
)
```

Rules:

- Each environment is one of three kinds: LocalStack (`localstack` set), a custom endpoint (`endpoint` set), or real AWS.
- A real-AWS environment must set `accountId`, and that account must also appear in `allowedAccounts`. Requiring it in two places means a copy-paste mistake in one place can't point a run at the wrong account.
- Values that depend on the environment are written as functions of `{ environment, vars }`.

Example:

```ts
import { defineConfig } from 'dye-test'

export default defineConfig({
  environments: {
    local:   { region: 'us-east-1', localstack: true, vars: { stage: 'local', inventoryApi: 'http://localhost:3001' } },
    dev:     { region: 'ap-southeast-2', accountId: '111111111111',
               vars: { stage: 'dev', inventoryApi: 'https://inventory.dev.example.internal' } },
    staging: { region: 'ap-southeast-2', accountId: '222222222222',
               vars: { stage: 'staging', inventoryApi: 'https://inventory.staging.example.internal' },
               ready: [{
                 name: 'inventory is running this commit',
                 call: 'GET /version', api: 'inventory',
                 expect: { status: 200, body: { commit: process.env.CI_COMMIT_SHA ?? { $any: true } } },
               }] },
  },
  defaultEnvironment: 'local',
  allowedAccounts: ['111111111111', '222222222222'],
  apis: {
    inventory: { baseUrl: ({ vars }) => vars.inventoryApi as string },
  },
  flows: ['e2e/flows/*.ts'],
  fixtures: ['e2e/fixtures/*.ts'],
  scenarios: ['e2e/scenarios/**/*.dye.yaml'],
})
```

### 4.3 Layering

For each setting, the first source that sets it wins:

1. CLI flags (`--env`, `--profile`, `--config`);
2. environment variables (`DYE_ENV`, `DYE_PROFILE`, `DYE_OWNER`, …);
3. `.dye/state.json` (written by `dye env use <name>`) and `.dye/local.json`;
4. `dye.config.ts`;
5. built-in defaults (§17).

`.dye/local.json` may only hold personal settings: `owner`, and `profiles` (account id → profile name). Anything that changes how tests behave (timeouts, defaults, matching) is rejected there, so tests can't behave differently on different machines.

```json
{ "owner": "dfranz", "profiles": { "222222222222": "acme-staging-admin" } }
```

The environment comes from the same order: `--env`, then `DYE_ENV`, then `.dye/state.json`, then `defaultEnvironment`. If none is set, the command fails with an error that lists the environments.

### 4.4 Resource references

Adapters accept a name or an ARN, and resolve names in the environment's region and account.

| Service | Accepts | Resolution |
| --- | --- | --- |
| Kinesis | stream name or ARN | Passed as `StreamName` or `StreamARN`. |
| SNS | topic name or ARN | A name becomes `arn:<partition>:sns:<region>:<account>:<name>`. |
| SQS | queue name or ARN | `GetQueueUrl`, with the owner account when given an ARN. |
| S3 | bucket name (+ key) | Every request sends `ExpectedBucketOwner` = the environment's account. |
| DynamoDB | table name or ARN | Used directly. |
| EventBridge | bus name or ARN | Passed as `EventBusName`; `default` is the default bus. |
| CloudWatch Logs | log group name or ARN (with or without `:*`) | A name is passed as `logGroupName`; another account's group by its ARN, as `logGroupIdentifier`. |

The partition comes from the ARN returned by the caller-identity check. Names can be functions of `{ environment, vars }` in TypeScript, or contain `${vars.*}` in YAML.

### 4.5 Readiness gate

An environment can list `ready` checks. They run once per invocation, after the account guard and before any test or scenario:

- **Who runs them:** the CLI, the global setup for test runners, or otherwise the first `dye.run` in a process.
- **What they're for:** in CI, a finished deploy doesn't mean the new version is serving. Polling a version endpoint until it reports the commit being tested stops tests passing or failing against the old version.
- **How each check runs:** like `eventually`, at a fixed `interval` (default 5 s), for up to `within` (default 10 min).
- **On failure:** a check that never passes throws `DyeNotReadyError`, and the CLI exits with code 4.
- **Skipping:** `--skip-ready` or `DYE_SKIP_READY=1`.
- **Output:** the banner reports each check, for example `ready: inventory is running this commit ✓ 42s`.

---

## 5. Credentials and the account guard

### 5.1 Resolving credentials

For each environment, the first rule that applies wins:

1. **LocalStack.** Use static credentials `test`/`test` with path-style S3 addressing. The endpoint is, in order:
   - the environment's `localstack.endpoint`;
   - `AWS_ENDPOINT_URL`;
   - `http://localhost:4566`.

   Honouring the standard variable lets CI point at a different host (on GitLab, `http://localstack:4566`) without editing the config.
2. **Credentials already in the process environment.** If `AWS_ACCESS_KEY_ID`, `AWS_WEB_IDENTITY_TOKEN_FILE` or the container credential variables are set, use the SDK default chain. This is the CI path: GitHub Actions OIDC, GitLab `id_tokens` and similar (§16.2).
3. **An explicit profile:** `--profile`, then `DYE_PROFILE`, then `.dye/local.json` `profiles[accountId]`.
4. **A detected profile.** Read `~/.aws/config` and collect the profiles for the environment's `accountId`. A profile matches if its `sso_account_id` equals the account id, or its `role_arn` is in that account.
   - **One match:** use it.
   - **Several matches:** prefer the environment's `profile` (if listed), then the one whose `sso_role_name` or role name equals the environment's `role`. Otherwise fail with an error that lists the matches and shows the `.dye/local.json` line to add.
   - **No matches:** if the environment's `profile` exists, use it. Otherwise fail with: `No AWS profile found for account 111111111111. Run "aws configure sso", or add one to .dye/local.json.`

   This means a team commits account ids, not personal profile names, and most people need no setup beyond their existing AWS profiles. Profiles are loaded with `fromIni`, which covers SSO, `credential_process` tools and assume-role chains.

The banner (§5.3) shows which rule was used, and which profile.

**Real-AWS environments ignore configured endpoint URLs.** If `AWS_ENDPOINT_URL` or a service-specific `AWS_ENDPOINT_URL_*` variable is set (for example, left over in a shell from LocalStack work), dye-test doesn't apply it and prints a warning. It does this with the SDK's per-client `ignoreConfiguredEndpointUrls` option, so the process environment is left alone.

### 5.2 Sign-in

The recommended setup is one `sso-session` block in `~/.aws/config` with one profile per account, created with `aws configure sso`. A single `aws sso login` then covers every account the session can reach, and the SDK refreshes the token for the session's full length.

- **`dye login [env]`** runs `aws sso login --profile <the environment's resolved profile>` with the terminal attached. It needs AWS CLI v2, and prints install instructions if the CLI is missing. *Later:* native device-code login through the SSO OIDC API, to drop the CLI dependency.
- **`dye env`** prints the current environment, the resolved profile, and the identity from the guard. **`dye env use <name>`** switches the default environment.
- **Expired or missing sessions.** Credentials are resolved, and the guard run, before the first step. So an expired or missing SSO session fails straight away with a `DyeAuthError`, never with a raw SDK stack trace and never partway through a run:

  ```text
  AWS SSO session for profile "dev" has expired or isn't signed in.
  Run: npx dye login dev
  ```

- **(verify)** SDK v3 had a bug refreshing `sso-session` tokens (aws-sdk-js #4441 / #4798). Confirm the current release handles it.

### 5.3 Account guard

The guard runs before any other AWS call:

1. Call `sts:GetCallerIdentity`.
2. **Real AWS:** the caller's account must equal the environment's `accountId` and be in `allowedAccounts`. **LocalStack and custom endpoints:** the client must use the configured endpoint, and the caller account must be the emulator's (LocalStack: `000000000000` unless configured otherwise).
3. Every ARN used must be in an allowed account. That includes ARNs in source and checkpoint references, and ARN-looking strings in `aws` step inputs. S3 requests also send `ExpectedBucketOwner`.
4. If any check fails, throw a `DyeGuardError` and make no further calls. The CLI exits with code 3.

The banner is printed by every CLI command, and once per test-runner invocation:

```text
dye  env=staging  account=222222222222  role=TestRunner  via=profile:acme-staging (detected)  region=ap-southeast-2
```

---

## 6. Runs, ids and dyes

- **Owner:** `DYE_OWNER`, then `.dye/local.json` `owner`, then the OS username. It is lowercased, limited to `[a-z0-9]` and at most 12 characters. CI should set `DYE_OWNER=ci`.
- **Host tag:** the first 6 base36 characters of a hash of the hostname.
- **Run id:** `<owner>-<ulid>`, lowercase, for example `dfranz-01jy3k8q9x4m2b7c5d6e8f9g0h`. The short id used for display is the last 6 characters.
- **Dyes:** the primary dye `run.dye` is created at run start. More can be created with `run.uid(name, spec?)`. Every dye is registered with the run and the tap host, so observations can be matched and near misses detected (§9.6).

| Format | Example | Notes |
| --- | --- | --- |
| `dye` (default) | `dye-01jy3k8q…`, `dye-sku-01jy3k8q…` | Easy to recognise. Allows the SNS prefix filter (§9.3). The ULID's time part dates it. |
| `uuid` | `3f0c9a1e-…` (v4) | For fields validated as UUIDs. |
| `uuidv7` | time-ordered UUID | |
| `ulid` | `01jy3k8q…` | |
| `numeric` | `482913077514` | Option `digits` (default 12). |
| function | | TypeScript only. Must return a unique string. |

The format can be set at three levels: `config.dye`, per run (`RunOptions.dyes`), or per scenario (`dyes:`).

---

## 7. TypeScript API

### 7.1 Declarations

```ts
export function defineConfig(config: DyeConfig): DyeConfig
export function defineFlow<S extends SourceMap, C extends CheckpointMap>(
  name: string, def: { sources?: S; checkpoints?: C },
): Flow<S, C>
export function defineFixture<P, D extends Json>(name: string, def: FixtureDef<P, D>): Fixture<P, D>
export const dye: {
  // With a flow: its source and checkpoint names are typed inside fn
  run<S, C, T>(flow: Flow<S, C>, fn: (run: Run<S, C>) => Promise<T>, opts?: RunOptions): Promise<RunResult<T>>
  // Without a flow: pass adapter objects (kinesis.stream(...), sns.topic(...)) directly
  run<T>(fn: (run: Run) => Promise<T>, opts?: RunOptions): Promise<RunResult<T>>
  // later: many(...) for latency sampling over n runs
}

interface Flow<S, C> { readonly name: string; readonly sources: S; readonly checkpoints: C }

interface RunOptions {
  name?: string                     // default: current test name if the runner exposes it, else flow name
  env?: string
  timeout?: Duration                // whole run, excluding cleanup
  dyes?: Record<string, DyeSpec>    // first entry is the primary dye
}

interface RunResult<T> { value: T; trace: Trace; report: RunReport }

interface PutResult {
  id: string                        // the trace entry's id
  at: Timestamp                     // AWS time where the service gives one (Kinesis readback), else local
  meta: Record<string, unknown>     // messageId, sequenceNumber, shardId, versionId, etag, ...
}

interface Run<S = SourceMap, C = CheckpointMap> {
  readonly id: string
  readonly short: string
  readonly environment: EnvInfo     // { name, region, accountId, localstack }
  readonly vars: Vars
  readonly dye: string              // primary dye
  readonly dyes: Record<string, string>
  uid(name: string, spec?: DyeSpec): string

  fixture<P, D>(fixture: Fixture<P, D>, params?: P, opts?: { id?: string }): Promise<D>   // id: trace id
  tap(checkpoint: keyof C | CheckpointDef): Promise<void>     // open + wait until live (§7.5)
  put(source: keyof S | SourceDef, payload: unknown, opts?: PutOptions): Promise<PutResult>
  reach(checkpoint: keyof C | CheckpointDef, opts?: ReachOptions): Promise<Observation>
  reach(checkpoint: keyof C | CheckpointDef, opts: ReachOptions & { count: number }): Promise<Observation[]>
  never(checkpoint: keyof C | CheckpointDef, opts: NeverOptions): Promise<void>
  eventually<T>(label: string, fn: (attempt: number) => Promise<T>, opts?: EventuallyOptions): Promise<T>
  step<T>(label: string, fn: () => Promise<T>): Promise<T>      // custom traced step
  sleep(duration: Duration, opts?: { id?: string }): Promise<void>
  onCleanup(fn: () => unknown, label?: string): void

  readonly api: Record<string, HttpClient>   // from config.apis
  readonly http: HttpClient                  // absolute URLs
  readonly fetch: typeof fetch               // for generated API clients (§7.9)
  readonly aws: { config: AwsClientConfig }  // build any SDK v3 client: new XClient(run.aws.config)
  readonly trace: Trace
  readonly signal: AbortSignal               // aborted on timeout / interrupt
}

interface PutOptions {
  id?: string                       // trace id; default: source name
  partitionKey?: string; explicitHashKey?: string; readback?: boolean     // kinesis
  attributes?: Record<string, string>; subject?: string                   // sns / sqs
  groupId?: string; dedupId?: string; delay?: Duration                    // FIFO / sqs
  key?: string; contentType?: string; metadata?: Record<string, string>   // s3
  source?: string; detailType?: string; resources?: string[]              // eventbridge
  cleanup?: boolean                 // default true where the service supports it
  marker?: boolean
}

interface ReachOptions {
  id?: string                       // trace id; default: checkpoint name
  correlate?: string                // override the checkpoint's path
  equals?: string | number          // expected value at the path; default: run.dye
  match?: Matcher | ((o: Observation) => boolean)
  count?: number                    // distinct observations required (default 1)
  key?: Record<string, unknown> | string   // lookup override (DynamoDB key / S3 key)
  within?: Duration
  interval?: Duration               // lookups only: fixed poll interval (§7.7)
  partitionKey?: string             // Kinesis taps only: read just the shard this key maps to (§9.4)
}

interface NeverOptions extends Omit<ReachOptions, 'count'> { within: Duration }
interface EventuallyOptions {
  within?: Duration
  interval?: Duration               // set: fixed, no backoff. Unset: backoff (§17)
}

interface FixtureDef<P, D> {
  create(ctx: FixtureContext & { run: Run; fixtures: Record<string, unknown> }, params: P): Promise<D>
  delete(ctx: FixtureContext, data: D): Promise<void>   // must work from data + ctx alone (§11.2)
}
interface FixtureContext {
  environment: EnvInfo; vars: Vars
  api: Record<string, HttpClient>; http: HttpClient; fetch: typeof fetch
  aws: { config: AwsClientConfig }; log: Logger
}
```

Flow example:

```ts
import { defineFlow } from 'dye-test'
import { kinesis, dynamodb, sns } from 'dye-test/aws'

export const orders = defineFlow('orders', {
  sources: {
    ordersIn: kinesis.stream(({ vars }) => `orders-in-${vars.stage}`),
  },
  checkpoints: {
    stored:   dynamodb.table(({ vars }) => `orders-${vars.stage}`, { key: ({ dye }) => ({ orderId: dye }) }),
    reserved: sns.topic(({ vars }) => `inventory-events-${vars.stage}`, { correlate: '$.body.orderId', after: 'stored' }),
    shipped:  sns.topic(({ vars }) => `fulfilment-events-${vars.stage}`, { correlate: '$.body.orderId' }),
  },
})
```

Key and name functions receive `{ dye, dyes, vars, environment }`.

`dye.run` is the only way to start a run. The flow is passed first for two reasons. TypeScript can then type `run.put('ordersIn')` and `run.reach('stored')` against it, so a typo is a compile error. And the run knows which taps to open before fixtures are created (§7.2). `dye` is a namespace rather than a bare function so that later modes, such as `dye.many`, can sit beside `run`.

### 7.2 Run lifecycle

1. Load config, select the environment, resolve credentials and run the guard. All of this is cached per process.
2. Create the run id and dyes, and register the dyes with the tap host.
3. Open all SNS taps for the flow's checkpoints (or, in YAML, the scenario's checkpoints), and wait until they are live.
4. Run `fn`. In YAML, fixtures are created first, then the steps run.
5. Run the cleanup registry in a `finally` block (§11.1).
6. Return `RunResult`, or throw a `DyeError` that has the trace in its message.

### 7.3 Sources

| Factory | `put` calls | Options | Auto-cleanup | Timestamp |
| --- | --- | --- | --- | --- |
| `kinesis.stream(name)` | `PutRecord` | `partitionKey` (default: primary dye), `explicitHashKey`, `readback` (default true) | none (records can't be deleted) | `ApproximateArrivalTimestamp` read back from the record, else local |
| `sqs.queue(name)` | `SendMessage` | `attributes`, `delay`, FIFO: `groupId` (default: dye), `dedupId` (default: random) | none (the application consumes it) | local |
| `sns.topic(name)` | `Publish` | `attributes`, `subject`, FIFO: `groupId`, `dedupId` | none | local |
| `s3.bucket(name)` | `PutObject` | `key` (required, unless the bucket has one: `s3.bucket(name, { key })`), `contentType`, `metadata` | `DeleteObject` with the returned `VersionId` | local |
| `dynamodb.table(name)` | `PutItem` (document client) | none | `DeleteItem` by the item's key (key schema from a cached `DescribeTable`) | local |
| `eventbridge.bus(name)` | `PutEvents`, one entry | `source` and `detailType` (both required: the bus's rules match on them), `resources` | none (the application consumes events) | local |

How payloads are encoded:

- **General:** objects are sent as JSON, strings as UTF-8, and `Uint8Array` as raw bytes.
- **SQS and SNS:** message bodies are text, so a `Uint8Array` payload is a `DyeConfigError`.
- **S3:** the default content type follows the payload: `application/json`, `text/plain; charset=utf-8` or `application/octet-stream`.
- **DynamoDB:** the payload is the item, an object; `undefined` attributes are dropped.
- **EventBridge:** the payload is the event's `detail`, so it must be an object. `PutEvents` answers 200 even when an entry fails, so a failed entry is an error naming its `ErrorCode`.
- **FIFO:** a queue or topic is treated as FIFO when its name ends in `.fifo`. `delay` on a FIFO queue is a `DyeConfigError`, because SQS doesn't allow per-message delays there.
- **Options:** a put option that doesn't apply to the source (for example `delay` on SNS) is a `DyeConfigError` rather than being ignored.

Auto-cleanups run at teardown and are also written to the ledger (§11). `cleanup: false` skips them.

**Never overwrite.** S3 and DynamoDB puts are conditional, so dye-test never replaces data it didn't write, which its cleanup would then delete (R6):

- **S3:** `PutObject` with `IfNoneMatch: '*'`. The cleanup deletes the exact `VersionId` written, so a versioned bucket keeps no version or delete marker from the test.
- **DynamoDB:** `PutItem` with `attribute_not_exists(<partition key>)`. The key schema comes from `DescribeTable`, once per session. The cleanup deletes by the item's full key, which the ledger stores in AttributeValue form, with binary values in base64.
- **If the key already exists,** the put fails with a `DyeGuardError` that suggests putting a dye in the key.

**Marker.** dye-test marks injected data where it can do so without touching the payload:

- the SQS/SNS message attribute `dye-test-run`;
- S3 object metadata `dye-test-run`;
- the HTTP header `x-dye-test-run`.

EventBridge events carry no marker: there's nowhere to put one without changing `detail`.

Nothing requires services to read the marker. It is left off when adding it would exceed the 10-message-attribute limit, and `marker: false` (config or per put) turns it off for consumers that reject unknown attributes.

**Readback.** For Kinesis puts, `PutRecord` returns the shard and sequence number. Readback then calls `GetShardIterator AT_SEQUENCE_NUMBER` and `GetRecords` with `Limit: 1`, which gives an AWS-clock timestamp for the first hop at the cost of one read on the source stream.

### 7.4 Checkpoints

| Factory | Kind | Matched by | Options | Timestamp |
| --- | --- | --- | --- | --- |
| `sns.topic(name, opts)` | tap (§9.3), or through logs where `createTaps` is off (§9.9) | value at `correlate` | `correlate` (required), `match`, `filter: 'none' \| 'dye-prefix'`, `decode`, `logs`, `after` | envelope `Timestamp` (publish time), 1 ms |
| `kinesis.stream(name, opts)` | tap (§9.4) | value at `correlate` | `correlate` (required), `partitionKey` (shard hint: a key, or a function of the dyes), `match`, `decode`, `after` | `ApproximateArrivalTimestamp`, 1 ms |
| `sqs.queue(name, opts)` | through logs only (§9.9) | `contains` (default) or a path into the message | `correlate`, `match`, `logs`, `after` | when the consumer logged it, approximate |
| `eventbridge.bus(name, opts)` | through logs (§9.9) | `contains` (default) or a path into the event's `detail` | `correlate`, `match`, `logs`, `after` | when the consumer logged it, approximate |
| `dynamodb.table(name, opts)` | lookup | `GetItem(key)` | `key` (required), `match`, `timestampFrom` (path to an item attribute holding a time), `after` | observation time ± poll interval, or `timestampFrom` |
| `s3.bucket(name, opts)` | lookup | `HeadObject(key)` | `key` (required), `match`, `decode`, `after` | `LastModified`, 1 s |
| `logs.group(name, opts)` | tap (§9.8), read-only | `contains` (default): the dye anywhere in the line; or a path into a structured line | `correlate`, `match`, `after` | the log event's timestamp, from the emitting service's clock, 1 ms |
| HTTP | lookup via `run.eventually` (§7.7) | | | observation time ± interval |

- **`correlate`** is a path (§7.8) into the observation, for example `$.body.orderId` or `$.attributes.correlationId`. Or it is `contains`: the value appears anywhere in the body (as text, or as JSON). That's the default for log groups, whose lines a test doesn't shape; dyes are long and unique, so a substring match is safe. A timeout says `0 contained the dye` rather than `0 matched <path>`, and "dye found elsewhere" doesn't apply.
- **`equals`** on `reach` is the expected value; it defaults to the primary dye.
- **`decode`** is one of:
  - `'auto'` (default): JSON if it parses, otherwise UTF-8 text;
  - `'json'`, `'text'`, `'gzip-json'` or `'base64'`;
  - a function (TypeScript only).
- **`after`** names the upstream checkpoint, used for trace deltas (§10).

```ts
interface Observation {
  checkpoint: string
  body: unknown                         // decoded payload: SNS Message, Kinesis data, DynamoDB item, S3 content
  attributes: Record<string, string>    // SNS message attributes, flattened to name → value
  meta: Record<string, unknown>         // messageId, topicArn, sequenceNumber, shardId, partitionKey, etag, versionId, ...
  at: Timestamp                         // §10
  observedAt: number                    // local epoch ms
  duplicates: number                    // extra deliveries of the same message
  raw: unknown                          // service-native record, for debugging
}
```

### 7.5 `reach`

- **What it waits for:** `count` distinct observations (by message id, sequence number or key) whose `correlate` value equals `equals` and which satisfy `match`. It returns one observation, or an array when `count` is given.
- **Comparing:** correlate values compare as strings, so a numeric dye matches a field holding the number.
- **Tap window:** for taps, it considers everything the tap buffered from 5 s before run start, not only what arrives after `reach` is called.
- **Correlated but not matching:** messages that match the dye but fail `match` don't fail the step. `reach` keeps waiting (it may be a different event type) and reports them as near misses if it times out.
- **Timeout:** throws a `DyeTimeoutError` with near misses (§9.6).
- **Lookups** find one item or object by its key, so `count` (other than 1), `correlate` and `equals` are a `DyeConfigError` there. An item or object that exists but fails `match` counts as "not yet", and the last mismatch is reported on timeout. A configuration or permissions error ends the step at once rather than being retried.
- **Taps must cover the run before it does anything that could produce the message.** Each tap says from when it is sure to see a message: a new SNS subscription from its creation plus warm-up, a reused one from its claim, a Kinesis reader from where its iterators start.
  - Flow and scenario taps are opened, and waited on, before fixtures are created (§7.2). A wait shows in the trace as a `taps` entry.
  - Ad-hoc checkpoints need `await run.tap(...)` before the fixture or put that triggers them.
  - `reach` on a tap that only covers the run from after its first fixture or put fails with a `DyeTapError` that explains why, rather than risking a silent miss. A run that hasn't acted yet just waits for the tap.
  - Kinesis taps read from the past, so they can be opened at any time.

### 7.6 `never`

`never` passes if nothing matching appears in its window.

- **Taps:** the window runs from 5 s before run start until `within` after the step starts. That way a `never` placed late in a test still covers messages that arrived early.
- **Lookups:** polls for `within`.
- **Inconclusive:** the step fails with a `DyeTapError` instead of passing if the tap doesn't cover the run from its first fixture or put (as for `reach`, §7.5), or if the tap failed to read during the window.
- **Trace:** a passing `never` shows as `not seen within 5s`.
- **Positive control:** docs recommend pairing every `never` with a `reach`, in the same run, on something that should arrive. That proves the observation path works.

### 7.7 `eventually`

`run.eventually(label, fn, opts)` calls `fn` until it returns without throwing, then returns its value. The function should assert the full expected state, not a precondition:

```ts
// right: retries until the stock really is 3
await run.eventually('stock', async () => {
  const res = await run.api.inventory.get(`/skus/${sku.id}`)
  expect(res.status).toBe(200)
  expect(res.body.stock).toBe(3)
})
```

On timeout it throws a `DyeTimeoutError` with the last error, the number of attempts, and the last HTTP request and response made inside `fn`, which are recorded automatically.

**Intervals.**

- **Set:** `interval: '1s'` means exactly that: a fixed wait with no backoff.
- **Unset:** backoff (§17).
- **No overlap:** the wait runs from the end of one attempt to the start of the next, so attempts never overlap. A slow attempt only delays the next one.
- **Lookups too:** lookup checkpoints (`reach` and `never` on DynamoDB or S3) accept `interval` with the same meaning.

### 7.8 Paths and matchers

**Paths** use a restricted JSONPath: `$` root, `.name`, `['name']` and `[n]`. There are no wildcards or filters, and a missing segment gives `undefined`.

**Matchers** (`match` in TypeScript; `match` and `expect` in YAML) are subset matches:

- **Objects:** every expected key must match the actual value at that key; extra actual keys are ignored.
- **Arrays:** must be the same length and match element by element. Use `$contains` for a partial match.
- **Scalars:** strict equality with no coercion, so `"3"` doesn't match `3`.
- **Operators:** an object whose only key starts with `$` is an operator:

  | Operator | Matches when the actual value… |
  | --- | --- |
  | `$ne`, `$gt`, `$gte`, `$lt`, `$lte` | compares as stated with the operand |
  | `$in` | is one of the values in an array |
  | `$exists: true` / `$exists: false` | is present / absent |
  | `$regex` | matches the pattern |
  | `$contains` | contains a matching element, or the substring |
  | `$any` | is anything |

- **Escaping:** a literal key that starts with `$` is written `$$key`.
- **Functions:** in TypeScript, `match` can also be a function `(o: Observation) => boolean`.

A mismatch is reported as a diff by path, for example `body.stock: expected 3, got 5`.

### 7.9 HTTP client

- **Clients:** `run.api.<name>` comes from `config.apis`; `run.http` takes absolute URLs.
- **Methods:** `get(path, opts?)`, `post(path, body, opts?)`, `put`, `patch`, `delete`, and `request({ method, path, query, headers, body })`.
- **Responses:** each call returns `{ status, headers, body }`. The body is parsed when the content type is JSON, otherwise returned as text.
  - It never throws on a non-2xx status.
  - It throws `DyeHttpError` on network errors and timeouts (default 10 s).
- **Auth:** static or async `headers`, or `sigv4`, which signs with the environment's credentials (default service `execute-api`).
- **Marker:** it adds `x-dye-test-run` unless `marker: false`.

**`run.fetch`** is a standard `fetch` for generated API clients. Most generators accept a custom `fetch`, including openapi-fetch, hey-api, orval and openapi-generator's `typescript-fetch`. Calls made through it are treated like calls through `run.api`:

- **Config applies by URL:** a request whose URL starts with a configured API's `baseUrl` gets that API's headers and signing.
- **Marker:** the `x-dye-test-run` header is added.
- **Default timeout:** 10 s, unless the caller passes its own `signal`.
- **Recording:** the request and response go into the trace and `eventually` diagnostics. The response is cloned before reading, and at most 64 KB of the body is kept.

```ts
import createClient from 'openapi-fetch'
import type { paths } from '../generated/inventory'

const inventory = createClient<paths>({ baseUrl: run.vars.inventoryApi as string, fetch: run.fetch })
const { data } = await inventory.GET('/skus/{id}', { params: { path: { id: sku.id } } })
```

*Later:* registering a generated client in config so `run.api.inventory` is the typed client itself.

### 7.10 Errors

Every error extends `DyeError`, and its `message` includes the run's trace summary, so any test runner shows where it got stuck.

| Error | When |
| --- | --- |
| `DyeConfigError` | Invalid config, scenario or reference. |
| `DyeAuthError` | Missing or expired credentials. |
| `DyeGuardError` | The account guard refused. |
| `DyeNotReadyError` | A readiness check (§4.5) didn't pass in time. |
| `DyeTimeoutError` | `reach`, `eventually` or the whole run timed out. |
| `DyeAssertionError` | `never` saw a match, a YAML `expect` failed, or a latency assertion failed. |
| `DyeTapError` | A tap couldn't be created, or wasn't live when it needed to be. |
| `DyeHttpError` | HTTP network error or timeout. |
| `DyeCleanupError` | Cleanup failed and `cleanupFailures: 'fail'` is set. |

### 7.11 Test-runner integration

- **Basic use:** `dye.run()` resolves to a `RunResult` or throws, and works inside any test function.
- **Timeouts:** the runner's test timeout must exceed the run timeout plus the cleanup timeout. Otherwise the runner abandons the test before cleanup finishes. Vitest's default of 5 s is far too short, so docs recommend a separate e2e project with `testTimeout: 600_000`. dye-test enforces its own timeouts.
- **Global setup:** `dye-test/vitest/setup` and `dye-test/jest/setup` are optional. They:
  - resolve credentials and run the guard once;
  - run the readiness checks (§4.5);
  - print the banner;
  - sweep the owner's stale taps (`sweep.auto`, §11.3);
  - start the broker (§9.2), which the Vitest setup's returned teardown and `dye-test/jest/teardown` stop.

  Without the setup, each worker process hosts its own taps. That works, but creates one tap queue per worker per topic.
- **`yamlSuite(globs?, { tags?, grep?, vars? })`** (`dye-test/vitest`) registers each YAML scenario as a Vitest test, so YAML and TypeScript tests share one invocation, one broker and one report.
  - It reads the disk, so a test file awaits it at the top level: `await yamlSuite('e2e/**/*.dye.yaml')`. Without globs it uses the config's `scenarios`. This works in both the forks and threads pools.
  - Tests are grouped by file and named after the scenario. A file that isn't valid becomes a failing test listing its problems; a scenario for other `environments` is skipped.
  - Each test's timeout is the scenario's run timeout plus the cleanup budget and a margin, so the runner's own `testTimeout` doesn't cut cleanup short.
  - With `report.dir`, each scenario writes its JSON report, as under `dye run`.

---

## 8. YAML scenarios

### 8.1 File shape

```yaml
# yaml-language-server: $schema=../node_modules/dye-test/schema/scenario.json
name: order reserves stock     # required
description: optional text
tags: [smoke]                  # select with --tag
environments: [local, dev]     # optional: only run in these
flow: orders                   # optional: lets steps use flow names instead of URIs
vars: { qty: 2 }               # defaults; environment vars and --var override, in that order
dyes:                          # optional; the first entry is the primary dye, ${dye}
  order: { format: uuid }
timeout: 5m
defaults: { within: 30s }
fixtures: []                   # §8.3
steps: []                      # required, §8.2
cleanup: []                    # extra teardown steps, §11.1
assert: []                     # §8.5
```

Top-level keys starting with `x-` are ignored, so they can hold YAML anchors for steps that repeat.

### 8.2 Steps

Each step has exactly one action key. It can also have `id` (default `step<N>`; used in `${steps.<id>}`, `assert` and the trace), `name` (display label) and `within`.

| Action | Value | Fields | Result (for `${steps.<id>...}`) |
| --- | --- | --- | --- |
| `put` | target | `body`, `item` (DynamoDB), `file` (S3 body from a file), `partitionKey`, `explicitHashKey`, `readback` (Kinesis), `attributes`, `subject`, `groupId`, `dedupId`, `delay` (SQS), `contentType`, `metadata`, `cleanup`, `source`, `detailType`, `resources` (EventBridge) | `{ meta }` |
| `reach` | target | `correlate`, `equals` (default `${dye}`), `match`, `count`, `key` (DynamoDB, S3), `partitionKey` (Kinesis shard hint), `decode`, `filter` (SNS), `interval` and `timestampFrom` (lookups) | the observation; with `count` > 1, `{ items: [...] }` |
| `never` | target | `correlate`, `equals`, `match`, `key`, `within` (required), `interval` (lookups) | none |
| `eventually` | `METHOD url-or-path`, or a nested `call`, `aws` or `run` step | the nested step's fields, `expect` (required except for `run`), `interval` | the passing attempt's result |
| `call` | `METHOD url-or-path` | `api`, `query`, `headers`, `body`, `expect` (optional, single attempt) | `{ status, headers, body }` |
| `aws` | `{ service, command, input }` | `expect` | `{ output }` |
| `run` | path to a module | `with` | `{ value }` |
| `sleep` | duration | none | none |

**Targets** have the form:

- `kinesis://<stream>`
- `sqs://<queue>`
- `sns://<topic>`
- `s3://<bucket>/<key>`
- `dynamodb://<table>`
- `eventbridge://<bus>` (a source; checkpoints arrive later in M5)
- `logs://<log group>`, for example `logs:///aws/lambda/reserve-stock` (a checkpoint only; `correlate` defaults to `contains`)

Each accepts a name or an ARN (§4.4). A value without `://` is a flow source or checkpoint name, and needs `flow:`. Targets of `reach` and `never`, and the fields that decide which tap they use (`correlate`, `filter`, `decode`), may only reference `vars`, `env`, `environment`, `run`, `dye` and `dyes`. That way every tap can be opened before the first fixture.

A field only some targets take is checked when the file loads, for example `subject` on a Kinesis put, or `key` on an SNS checkpoint. SQS and EventBridge targets are checkpoints seen through their consumers' logs (§9.9), and `logs:` (one log group or a list) names the groups when discovery can't find them. A log group can't be a source.

**The `aws` escape hatch.**

- `service` is the SDK client name: `eventbridge` loads `@aws-sdk/client-eventbridge`.
- `command` is given without the `Command` suffix.
- Clients other than the bundled five must be installed by the user; the error message says which package to install.
- ARNs in `input` go through the guard.

**`run`** loads a module whose default export is `(run: Run, args) => Promise<unknown>`. The path is relative to the scenario file, and the module is loaded with jiti, so it can be TypeScript.

**Step results** are plain JSON: dates become ISO strings and bytes base64. A `put` gives `{ id, at, meta }`, and a `reach` gives the observation without its `raw` record. A step's id is also its trace entry's id, so `trace.between` and latency assertions use it, and `name` sets the entry's label.

**`call`** without `expect` doesn't check the response. Its `within` is the request's timeout.

**`aws`** finds `@aws-sdk/client-<service>` in the project first, then among dye-test's own dependencies. Its output leaves out the SDK's `$metadata`.

**`eventually` repeats one step until it passes.** The value is either an HTTP request line (shorthand for a nested `call`), or a nested `call`, `aws` or `run` step:

- **`call` and `aws`:** an attempt passes when `expect` matches.
- **`run`:** an attempt passes when the module returns without throwing, and `expect` matches `{ value }` if given.
- **`interval`:** the same rules as §7.7.

```yaml
- id: job-done                          # poll an endpoint every second
  eventually: GET /jobs/${steps.start.body.jobId}
  api: jobs
  interval: 1s
  within: 2m
  expect: { body: { state: DONE } }

- eventually:                           # poll any AWS call
    aws: { service: dynamodb, command: GetItem, input: { TableName: "jobs-${vars.stage}", Key: { id: { S: "${dye}" } } } }
  expect: { output: { Item: { state: { S: DONE } } } }

- eventually:                           # poll custom logic
    run: ./checks/report-generated.ts
    with: { orderId: "${dye}" }
  interval: 5s
  within: 10m
```

**Reserved for 0.2: OpenAPI operation calls.** An API configured with `openapi: <path or URL>` will allow `call` and `eventually` to name an operation instead of a method and path:

```yaml
- eventually: inventory.getSku          # <api>.<operationId>
  params: { skuId: "${fixtures.sku.id}" }  # path and query parameters, by name
  expect: { status: 200, body: { stock: 3 } }
```

The request is built from the spec, and the response can optionally be checked against its schema. In 0.1, a value of the form `<name>.<name>` (not starting with an HTTP method) fails validation with "OpenAPI operation calls arrive in 0.2". That keeps the syntax free without a breaking change later.

### 8.3 Fixtures

```yaml
fixtures:
  - id: sku
    use: sku                   # a fixture defined in TypeScript (config `fixtures`)
    with: { stock: 5 }         # its params
  - id: customer               # or defined inline
    create:
      call: POST /customers
      api: crm
      body: { name: "${dye}" }
      expect: { status: 201 }
    data: { id: $.body.id }    # names → paths into the create result; this is what gets stored
    delete:
      call: DELETE /customers/${fixtures.customer.id}
      api: crm
```

Fixtures are created in order, can reference earlier ones, and are deleted in reverse order. A fixture's `delete` can also reference its own data, as `${fixtures.<its id>…}`.

- **Create:** without `expect`, a create must answer 2xx; with it, `expect` decides.
- **Data:** without `data`, an inline fixture's data is the create response's `body`.
- **Delete:** it succeeds on a 2xx or 3xx, and on 404 or 410, which mean the thing is already gone.
- **Ledger:** an inline fixture's `delete` is written to the ledger as an `http` entry, already interpolated: `{ method, target, api, headers, query, body }`. Sweep replays it with the config's `apis`, so it needs no scenario file.

### 8.4 Interpolation

`${...}` can appear in any string value. It is evaluated when the step runs.

| Root | Value |
| --- | --- |
| `dye` | the primary dye |
| `dyes.<name>` | a named dye |
| `run.id`, `run.short` | the run id and short id |
| `fixtures.<id>.<field>` | fixture data |
| `steps.<id>.<path>` | the step's result (§8.2) |
| `vars.<name>` | scenario, environment or `--var` values |
| `env.<NAME>` | process environment variables |
| `environment.name` / `.region` / `.accountId` | the selected environment |

- **Types:** a string that is exactly one `${...}` keeps the value's type, so `qty: "${vars.qty}"` gives the number 2. Anything else gives a string.
- **Escaping:** `$${` gives a literal `${`.
- **No logic:** there are no operators, functions or expressions. Use a `run:` step or TypeScript for logic.
- **Errors:**
  - A reference to an unknown fixture or step id is caught when the file loads.
  - An unknown field at runtime fails the step, and the error lists the fields that do exist.

### 8.5 Assertions

```yaml
assert:
  - latency: { from: send, to: reserved, under: 5s }     # fails the scenario
  - latency: { from: reserved, to: stock, warnOver: 10s } # warning only
```

`from` and `to` are step ids. The assertion uses AWS timestamps when both sides have them; otherwise the result is marked approximate. Shared dev environments are noisy, so docs recommend generous `under` limits and `warnOver` for anything tight.

### 8.6 Validation

The JSON Schema is generated from the zod definitions (`npm run schema`) as draft-07, which yaml-language-server reads best. It is shipped as `schema/scenario.json` and exported as `dye-test/schema/scenario.json`, which gives editor autocompletion.

`dye validate` checks scenario files without calling AWS or needing credentials. It reports every problem in one pass, each with its file, line and column, in file order. It reads the config when there is one, for its `scenarios` globs and to check flow names against its `flows`.

### 8.7 Example

```yaml
# yaml-language-server: $schema=../../node_modules/dye-test/schema/scenario.json
name: bulk upload ships order
tags: [smoke]
environments: [local, dev, staging]
dyes:
  order: { format: uuid }            # the upload parser requires UUID order ids
fixtures:
  - id: sku
    use: sku
    with: { stock: 5 }
steps:
  - id: upload
    put: s3://order-uploads-${vars.stage}/incoming/${dye}.json
    body: { orders: [{ orderId: "${dye}", sku: "${fixtures.sku.id}", qty: 2 }] }
  - id: parsed
    reach: kinesis://orders-in-${vars.stage}
    correlate: $.body.orderId
    partitionKey: ${dye}             # read only the shard this key maps to
  - id: reserved
    reach: sns://inventory-events-${vars.stage}
    correlate: $.body.orderId
    match: { body: { type: StockReserved, qty: 2 } }
  - id: shipped
    reach: sns://fulfilment-events-${vars.stage}
    correlate: $.body.reservationId  # this service only carries the reservation id
    equals: ${steps.reserved.body.reservationId}
    within: 60s
  - never: sns://inventory-alerts-${vars.stage}   # window covers the whole run so far
    correlate: $.body.orderId
    within: 5s
  - id: status
    eventually: GET /orders/${dye}
    api: fulfilment
    expect:
      status: 200
      body: { state: SHIPPED, items: { $contains: { sku: "${fixtures.sku.id}" } } }
assert:
  - latency: { from: upload, to: reserved, under: 10s }
```

---

## 9. Observation: taps and lookups

### 9.1 Tap host

By default there is one tap host per test process. The tap host:

- opens taps on request and reuses them for every run in the process;
- reads each tap continuously and decodes what it receives into observations;
- indexes observations by (tap, `correlate` path, value), for the values registered by live runs;
- keeps observations that match no registered value in a ring buffer (default 2 minutes or 5,000 per tap). The buffer is rescanned when a value is registered later, for example one taken from an earlier step's result;
- detects duplicates by each observation's key (SNS `MessageId`, Kinesis shard and sequence number);
- keeps counts for diagnostics: messages seen, matched and throttled;
- pauses its taps' readers while no run is active, and resumes them when one starts. Nothing is lost, because SQS keeps the messages and Kinesis readers read from the past, and a process with no active run has no long poll keeping it alive.

The run applies `match` and counts observations; the tap host only correlates. That keeps function matchers out of the broker (§9.2).

### 9.2 Broker

When the global setup is used (§7.11), the tap host runs in the test runner's main process and workers talk to it.

- **Transport:** HTTP/1.1 with JSON, over a Unix domain socket (a named pipe on Windows) in the OS temp directory. The socket path, a random token, and the broker's environment and account are passed to workers in `DYE_TEST_BROKER`. It reaches workers in Vitest's forks and threads pools and in Jest's, because the global setup sets it before they start.
- **Operations:** the tap host's own (§15), one route each:
  - `open(spec)` → `{ tapId, label, createdAt, coversFrom }`, opened with the broker's own adapters and checked by the broker's account guard;
  - `include(tapId, hint)`, `info(tapId)`;
  - `begin(run)` and `end(runId)`;
  - `wait(query)` → the correlated observations after a cursor, held for at most 20 s; the worker asks again until its own deadline;
  - `diagnose(query)` → counts and near misses for a timeout message.
- **Function matchers:** functions can't cross the socket. The broker only correlates, and the worker applies `match` (§9.1).
- **Function `decode`:** for the same reason, a tap with a function `decode` is hosted in the worker.
- **Environments:** a worker uses the broker only when its session's environment and account are the broker's. A run with another `env` hosts its own taps.
- **Fallback:** if `DYE_TEST_BROKER` is missing, the worker uses its own tap host. If the broker can't be reached, it does the same and logs a warning.
- **Teardown:** Vitest's setup returns a teardown that stops the broker; Jest's `dye-test/jest/teardown` does the same.

The CLI always uses one in-process tap host for all of its scenarios.

### 9.3 SNS tap

An SNS tap creates a queue and a subscription, so it only opens in environments with `createTaps: true` (R9). Elsewhere it fails with a `DyeTapError` that names the setting.

**Resources.** One SQS queue per (host, owner, topic, filter, slot):

- **Name:** `dyetest-<owner>-<host>-<hash8(topicArn + filter)>-<slot>`, with a `.fifo` suffix for FIFO topics.
- **Attributes:** `MessageRetentionPeriod` 300 s, `VisibilityTimeout` 30 s, SSE-SQS. The queue policy only lets that topic send (`sqs:SendMessage` with `aws:SourceArn` = the topic ARN). A FIFO topic gets a FIFO queue.
- **Tags:** `dye-test:managed=true`, `dye-test:owner`, `dye-test:host`, `dye-test:topic`, `dye-test:created`, `dye-test:heartbeat`, and `dye-test:subscription` when the ARN fits in 256 characters.
- **Subscription:** protocol `sqs` with `RawMessageDelivery=false`, so the envelope's `Timestamp`, `MessageId` and message attributes arrive. If the subscription is pending confirmation (cross-account topics), dye-test reads the `SubscriptionConfirmation` message from the queue and calls `ConfirmSubscription`, failing with a `DyeTapError` if none arrives within 60 s.
- **Unsubscribing (R5):** `Unsubscribe` only names a subscription, so dye-test's client only allows ARNs it has seen pointing at one of its own queues, in `Subscribe`, `ConfirmSubscription` or `ListSubscriptionsByTopic` output.

**Leasing** lets later invocations on the same host reuse a tap.

- **Claiming a slot:** slots are claimed with a lock file at `<user cache dir>/dye-test/locks/<queue>.lock`.
  - The file is created atomically (written aside, then hard-linked into place) and holds the process id; it is stale if that process is dead.
  - A stale lock is taken over through a short-lived `.takeover` guard file, so two claimers can't both break it and both hold the slot.
  - Slot 0 is tried first, then 1, 2 and so on, so two processes on one host never share a queue.
  - A slot whose queue name was deleted in the last 60 s is skipped for the next one: SQS refuses to create a queue with a recently deleted name (`QueueDeletedRecently`), and may still answer for the deleted queue meanwhile. That happens when the automatic sweep (§11.3) removes an idle tap just before the same run taps its topic again. A name is skipped when this process's sweep deleted it, or when SQS refuses it.
  - A normal exit removes the process's lock files.
- **On claim:** check that the queue still exists and is tagged as dye-test's (`GetQueueUrl`, `ListQueueTags`), and that the topic still lists its subscription (`ListSubscriptionsByTopic`). Recreate whatever is missing. A queue named `dyetest-*` without the managed tag is refused. Discard messages whose SNS `Timestamp` is more than the 5 s lead older than the claim.
- **While held:**
  - long-poll (20 s wait, 10 messages per receive), asking for a 5 s visibility timeout on each receive;
  - delete each message once ingested;
  - refresh the heartbeat tag every 5 minutes;
  - while no run is active, issue no new receives. The one in flight finishes and is ingested; only after a 2 s grace is it aborted, so the process can exit.

  SQS can hand a message to a long poll whose client has gone (an aborted receive, a killed process). The short per-receive visibility timeout makes such a message visible again within 5 s, rather than after the queue's 30 s.
- **On release:** delete the lock file and leave the queue and subscription for the next invocation. Taps idle for longer than `taps.maxIdle` (default 2 h) are removed by sweep (§11.3).

**Readiness.**

- A reused tap is ready immediately.
- A new subscription is ready `taps.warmup` after it is created. The default is 10 s on real AWS, to be measured in M6, and 1 s on emulators, which deliver at once. There is no safe way to check delivery directly: publishing a test message to an application topic would reach the application's own subscribers.

**Decoding.** SNS messages are text, so `decode` applies to the message's UTF-8 bytes, except `gzip-json`, which reads the message as base64 first. A message that can't be decoded as asked keeps its text as `body`, with the reason in `meta.decode`.

**Filtering.**

- **Default: none.** The queue receives every message on the topic, and the tap host discards anything that doesn't concern a live run.
- **Opt-in `filter: 'dye-prefix'`.** When the subscription is created, dye-test sets a message-body filter policy `{"<key path>": [{"prefix": "dye-"}]}`, so only test messages are delivered.
  - It is only valid when `correlate` is a plain `$.body.<key>.<key>` path and the dyes use the default format.
  - The filter is part of the tap's identity, so a filtered and an unfiltered tap on the same topic are separate queues.
- **Never filter on a specific dye value.** SNS filter policy changes take up to 15 minutes to take effect, and dye values change every run.
- **Correctness never depends on the filter.** The tap host checks every message itself.

### 9.4 Kinesis tap

A Kinesis tap needs no AWS resources: it is a set of shard readers inside the tap host.

- **Shards:**
  - With a `partitionKey` hint, only the shards whose hash key range contains `MD5(partitionKey)`, read as an unsigned 128-bit integer: one, or a parent and its child after resharding.
  - Without one, every shard open at or after the window start (`ListShards` with a `FROM_TIMESTAMP` filter).
  - Readers are added as runs ask for shards, and each shard has at most one reader per tap host.
- **Iterators:** `AT_TIMESTAMP`, set to 5 s before the earliest active run's start.
  - Follow `NextShardIterator`, and move to child shards after resharding.
  - When an iterator expires, renew it from the last sequence number read.
- **Read budget:** one reader per shard per tap host, making one `GetRecords` call per shard every `taps.kinesisPollInterval` (default 2 s).
  - Kinesis allows 5 reads per second per shard, shared by every standard consumer, including the application's own. A Lambda event source mapping polls about once per second per shard **(verify)**.
  - On `ProvisionedThroughputExceededException`, back off exponentially (the poll interval × 2ⁿ, up to 30 s) and count it. The trace reports throttles, because they may also be slowing the system under test.
  - Readback after a put (§7.3) is one read on the put's own shard, outside this continuous budget. It stays on by default, and falls back to local time when throttled.
- **Readiness:** a Kinesis tap is ready immediately, because it reads from the past.
- *Later:* optional enhanced fan-out consumers, which have their own throughput but cost money and take time to register.

### 9.5 Lookups

- **Polling:** the interval starts at 250 ms and grows by ×1.5 up to 2 s.
- **DynamoDB:** `GetItem` with `ConsistentRead`. The observation's `body` is the item.
- **S3:**
  - `HeadObject`, or `GetObject` instead when `match` needs the content: a function, or a pattern that mentions `body`. Content that can't be decoded as asked counts as "not yet", and is reported as the last state.
  - A 404 means "not yet".
  - A 403 fails straight away. Without `s3:ListBucket`, S3 answers 403 for missing objects too, so "not there yet" and "denied" can't be told apart; the error says to grant it.
  - dye-test never configures bucket notifications. Changing them replaces the bucket's whole notification configuration and conflicts with infrastructure-as-code.
- **Diagnostics:** the last state seen is kept, for example "item exists, `body.status` was PENDING, expected STORED".

### 9.6 Near misses

When a step times out, the error lists the following for each checkpoint:

1. **Correlated but not matched:** messages whose correlate value matched but which failed `match`, with the first diff.
2. **Dye found elsewhere:** messages that contain a registered dye at a different path. The path is reported; this usually means `correlate` is wrong.
3. **Silent tap:** no messages at all during the window. Either the topic was idle, or the subscription isn't delivering.
4. **Throttling:** Kinesis throttle counts.
5. **Last state:** for lookups and `eventually`, the last state, response or error.

"Stuck between X and Y" names the last checkpoint reached and the first one that failed.

### 9.7 Duplicates and ordering

Delivery is at-least-once. A message id or sequence number seen again increases `duplicates`; it doesn't count as a new observation. dye-test assumes no ordering between checkpoints.

### 9.8 CloudWatch Logs tap

A log group is read like a Kinesis stream: from the past, within a budget, and creating nothing, so it opens in any environment. It is how dye-test sees a hop through the service that handled it, when the resource itself can't be read without creating something (SNS, EventBridge) or at all (SQS).

- **Reader:** `FilterLogEvents`, one poller per log group per tap host, every `taps.logsPollInterval` (default 2 s). `FilterLogEvents` allows 5–25 calls a second per account (by region), shared by everyone in it.
- **Window:** from the lead before the earliest active run. Each poll overlaps the last by 60 s, because lines can reach CloudWatch Logs a while after their timestamp; event ids drop the repeats. A poll reads at most five pages, and the next carries on from where it stopped.
- **Filtering:** the host tells the tap which values runs are waiting for (`TapHandle.watch`). The tap asks for only those lines (`"dye-…"`, or `?"a" ?"b"` for several), and for a value new to it, looks back over the window once. With none (as for `dye tail`), it reads every line. The filter is only an optimisation: the host checks every line itself.
- **Observations:** `body` is the JSON a line holds (a structured line, or the message part of Lambda's text format, `time\trequest id\tLEVEL\tmessage`), else its text. `meta` has `logGroup`, `logStream` and `eventId`. `at` is the line's timestamp, from the clock of the service that logged it.
- **Throttling:** backs off as the Kinesis tap does, and counts it.
- **Later:** Live Tail streams lines instead of polling (15 sessions per account and region, billed per minute). M6 compares the two on real AWS.

### 9.9 Watching through logs

Some checkpoints can't be watched directly here: an SNS topic (or EventBridge bus) where `createTaps` is off, since its tap would create a queue and a subscription (or a rule); and an SQS queue anywhere, since reading it would take the application's messages (R3). These are watched through the logs of the services that consume them instead, read-only.

- **When:** the tap host decides when the tap opens. A tap adapter that `creates` resources falls back where `createTaps` is off; one that is `logsOnly` (SQS, and EventBridge until its rule taps) always does.
- **Discovery**, with read-only calls, from the resource to its consumers' log groups:
  - **SNS topic:** `ListSubscriptionsByTopic`. A Lambda subscriber's group comes from `GetFunctionConfiguration`: its `LoggingConfig.LogGroup`, else `/aws/lambda/<name>`. An SQS subscriber leads, through `ListEventSourceMappings`, to the Lambdas that read the queue. dye-test's own tap queues are skipped.
  - **SQS queue:** `ListEventSourceMappings` for the queue.
  - **EventBridge bus:** `ListRules` and `ListTargetsByRule`. A log group target is read directly; Lambda and SQS targets as above. Disabled rules and dye-test's own are skipped.
  - **What can't be seen** (an HTTPS subscriber, a queue no Lambda reads, a function in another account) is listed, and if nothing can be seen the checkpoint fails with a `DyeTapError` that says so and how to name log groups with `logs:`.
- **Override:** `logs:` on the checkpoint names the log groups, instead of discovery: for an ECS service polling a queue, or to pick among several.
- **Unwrapping:** each line is unwrapped back to the message the resource carried: the SQS record, then the SNS envelope (or SNS's Lambda event, `Records[].Sns`), then the message; or an EventBridge event's `detail`; including several messages from a batch logged in one line, and an event logged as a JSON string. An unwrapped message is keyed by its own id, so two consumers logging one message count as a duplicate. A line nothing unwraps from is kept as logged, marked `meta.unwrapped: false`.
- **Matching:** the run correlates by `contains` (the dye anywhere in the message or line), since the checkpoint's `correlate` points into the message, not the log line. `match` only passes for an unwrapped message; on a line that isn't the whole event, it's a near miss that says so.
- **`never`** through logs is inconclusive (`DyeTapError`) unless the dye shows up, in which case it fails as usual: a line that isn't logged proves nothing.
- **Labels:** the trace label gains `(via logs)`, a line under it says which groups and why (`via logs /aws/lambda/reserve (reserve subscribes to inventory-events)`), and the time is shown as approximate. The observation's `meta.via` and the JSON report carry the same. The host logs one warning per fallback with its caveats: it shows a consumer received the message, one step after the resource; its time is when the consumer logged it; `match` needs whole events logged; and what can't be seen.
- **`doctor`** shows each such checkpoint's route before anything runs (§13.3).

---

## 10. Trace and timing

Each step adds a trace entry: `{ id, kind, label, status, startedAt, endedAt, at?, after?, detail }`.

`at` is when the dye passed that point, recorded as `Timestamp { ms, clock: 'aws' | 'local', precisionMs, source }`.

| Point | Source | Precision |
| --- | --- | --- |
| Kinesis put | `ApproximateArrivalTimestamp` (readback) | 1 ms |
| Other puts | local clock, midpoint of the request | ± half the request time |
| SNS tap | envelope `Timestamp` | 1 ms |
| Kinesis tap | `ApproximateArrivalTimestamp` | 1 ms |
| S3 lookup | `LastModified`: whole seconds, truncated, so recorded as the middle of that second | ± 500 ms |
| DynamoDB lookup | observation time, or `timestampFrom` (epoch seconds or milliseconds, or ISO 8601; whole seconds as for S3) | ± poll interval |
| HTTP / `eventually` | observation time | ± interval |
| Seen through a consumer's logs (§9.9) | when the consumer logged it | shown as approximate, `~` |

- **Deltas:** each entry is shown relative to the run's first put and to its upstream: `after`, or by default the previous step. Flows can declare `after` to describe fan-out correctly.
- **Mixed clocks:** a delta between an AWS timestamp and a local one is marked `~`. dye-test doesn't correct clock skew, so machines should use NTP.
- **LocalStack:** the trace header warns that timings don't reflect AWS.
- **API:**
  - `trace.between(a, b)` returns milliseconds, and throws if either entry is missing;
  - `trace.span(a, b)` returns `{ ms, approximate, precisionMs }`;
  - `trace.entries`, `trace.toJSON()` and `trace.format()`.

---

## 11. Cleanup, ledger and sweep

### 11.1 Cleanup registry

- **What is registered:** fixture deletes, auto-cleanups from puts, `run.onCleanup()` callbacks, and YAML `cleanup:` steps.
- **Order:** last in, first out. YAML `cleanup:` steps are registered after fixtures and before steps. So they run after step cleanups and before fixture deletes, and among themselves in file order.
- **When:** always, in a `finally` block, whether the run passed, failed, timed out or was aborted.
- **Timeouts and errors:** each entry has a 30 s timeout, and the whole cleanup 2 minutes. Errors are collected, and one failure doesn't stop the rest.
- **Reporting failures:** failures are always reported. With `cleanupFailures: 'warn'` (the default) the test still passes; with `'fail'`, it fails. Either way, failed entries stay in the ledger for sweep.
- **Interrupts:**
  - **CLI:** SIGINT or SIGTERM aborts the running steps and runs cleanups, and a second signal exits immediately.
  - **Test runners:** the library installs no signal handlers; the ledger covers crashes.

### 11.2 Ledger

- **What is recorded:** every replayable cleanup entry, written as soon as the thing it cleans up has been created:

  ```text
  { runId, owner, environment, kind, name, data, createdAt, status }
  ```

  - `fixture`: the fixture name plus its JSON data. Sweep finds the delete hook by name in the config's `fixtures` modules.
  - `aws`: a command descriptor, for example `s3 DeleteObject { Bucket, Key, VersionId }`.
  - `http`: an inline YAML fixture's delete request, already interpolated (§8.3).
- **Local ledger:** `.dye/ledger/<runId>.jsonl`, one file per run, so parallel workers never share a file. The file is deleted once every entry has completed.
- **Shared ledger (optional):** with `ledger.s3`, each run's ledger is also kept at `<prefix>/<runId>.json` (default prefix `dye-test/ledger`), so a later CI job can sweep what a crashed CI job left behind. The bucket is test infrastructure, not part of the system under test.
  - **Writing:** the document (`{ version: 1, runId, entries, done }`) is replaced after each entry is recorded or completed, and deleted when the run finishes clean. A failed write is a warning, once per run: the local ledger still has everything.
  - **Reading:** `dye sweep` (and the automatic sweep with `sweep.auto: 'all'`) reads every document under the prefix and applies the same owner, environment and age rules as for local ledgers. A run found both locally and in S3 is replayed once, and progress is recorded in both.
  - **Its client** is separate from the adapters' and may only send `PutObject`, `GetObject`, `DeleteObject` and `ListObjectsV2`, on the ledger bucket and under the prefix.
- **Fixture requirements:** fixture `data` must be JSON-serialisable, and `delete` must work from `data` and its context alone, with no closures over the run.

### 11.3 Sweep

Sweep runs as `dye sweep`, and automatically at startup: in the test runners' global setup (§7.11) and in the CLI's tap commands (`tail`, and `run` from M4). A bare `dye.run` without the global setup doesn't sweep, so it stays fast.

| What | Selected when | Action |
| --- | --- | --- |
| Tap queues | Name `dyetest-*`, tagged `managed=true`, owner is you (or `--all-owners`), heartbeat older than `taps.maxIdle` (or `--older-than`), and not held by a live process on this machine | Unsubscribe its subscription (found through the topic tag with `ListSubscriptionsByTopic`, or the subscription tag), then delete the queue. |
| Orphan subscriptions | On topics named in flows or tags, with an endpoint that is your (or with `--all-owners`, any) `dyetest-*` queue that no longer exists | Unsubscribe. |
| Ledger entries | Run older than `sweep.maxAge` (default 1 h, which must exceed the run timeout plus cleanup) and not completed | Replay, and remove on success. |
| Lock files | Owning process is dead | Delete. |

- **Dry runs:** `--dry-run` lists what would be removed without deleting anything.
- **Other owners:** `--all-owners` requires `--older-than`.
- **Automatic sweep:** `sweep.auto` defaults to `'taps'`, which removes only your own stale taps. `'all'` also replays your own local ledger. Taps are only swept automatically where `createTaps` is on: elsewhere dye-test created none, and the role may not be allowed to list queues. `dye sweep` always tries. Problems in the automatic sweep are warnings; they never stop a run.
- **Ledgers:** only those whose entries are all yours and for the current environment, unless `--all-owners`.
- **Output:** one line per thing removed (or, with `--dry-run`, that would be), and exit code 1 if anything failed.

---

## 12. Concurrency

- **Isolation comes from dyes and fixtures.** Each run only matches its own dyes and only asserts on entities it created. Assertions on shared seed data or aggregate counts aren't supported, because they break as soon as two runs overlap.
- **One host:** one tap host per process, or one broker per test-runner invocation. Lock-file slots stop two processes sharing a tap queue.
- **Different hosts:** queue names include the owner and host, so their taps never overlap.
- **Read load:** each host stays within the Kinesis read budget (§9.4).
- **CLI:** scenarios run in parallel (`--concurrency`, default 4) and share one tap host.

---

## 13. CLI

0.1 ships eight commands. Others are only added once someone has needed them more than once (see the *later* list in §19).

```text
dye init                    Set up dye-test in this project
dye login [env]             aws sso login for the environment's resolved profile
dye env                     Show environment, resolved profile and identity (runs the guard)
dye env use <name>          Set the default environment for this project
dye run [paths...]          Run YAML scenarios (default: config `scenarios`)
dye validate [paths...]     Check scenarios against the schema; no AWS calls, no credentials needed
dye doctor [paths...]       Check that an environment is ready to test against
dye sweep                   Remove stale taps and replay cleanups from dead runs
dye tail <target>           Print messages from an SNS topic or Kinesis stream as they arrive
```

Global flags: `--env <name>`, `--profile <name>`, `--config <path>`. Every command except `init` and `validate` prints the banner (§5.3).

### 13.1 `init`

Interactive; `--yes` accepts every default. It never overwrites an existing file without asking, and with `--yes` it skips files that exist. It needs no credentials and prints no banner.

1. **Environments:** reads `~/.aws/config` and offers an environment for each account your profiles reach, with the profile's region. You name the ones you want (`dev`, `staging`); an account you don't name isn't added, so `--yes` never adds an account to `allowedAccounts`. `local` (LocalStack) is offered too, and is the default environment when chosen. Only `local` gets `createTaps: true`.
2. **Style:** asks TypeScript or YAML-only.
3. **Writes:**
   - `dye.config.ts`;
   - an example scenario, `e2e/example.dye.yaml`;
   - `.dye/` added to `.gitignore`.
4. **Vitest:** if Vitest is installed and you chose TypeScript, writes a separate `vitest.e2e.config.ts` (§7.11), and offers to add a `test:e2e` script to `package.json`.
5. **Optional extras:**
   - `docker-compose.localstack.yml`, pinned to a LocalStack 4.x tag;
   - a CI template (`--ci github` writes `.github/workflows/dye-e2e.yml`, `--ci gitlab` writes `.gitlab-ci.yml`, §16.2), for the first real-AWS environment, or LocalStack if there is none;
   - the example IAM policies `dye-test-read.json` and `dye-test-write.json`, with your account ids filled in (the taps policy stays in `docs/iam/`, since taps are off by default).

### 13.2 `run`

```text
--var <key=value>           Override a var; repeatable
--tag <tag>  --grep <text>  Select scenarios
--concurrency <n>           Parallel scenarios (default 4)
--reporter <name>           console | json | junit; repeatable (default console)
--out <dir>                 Report directory (default .dye/runs)
--bail                      Stop after the first failure
--trace always|failures     When to print traces (default always)
--skip-ready                Skip the readiness gate (§4.5)
```

Output is plain (no colours or spinners) when stdout isn't a terminal or `CI` is set.

Scenarios are found, loaded and checked before anything touches AWS: before credentials, the guard, the readiness gate and the automatic sweep. So an invalid scenario, or a filter that matches none, exits 2 at once and needs no sign-in.

### 13.3 `doctor`

`doctor` checks credentials, the guard and the readiness checks. It then checks every resource referenced by the config's flows and by any scenario paths given, using read-only calls:

| Resource | Check |
| --- | --- |
| Kinesis stream | `DescribeStreamSummary` |
| SNS topic | `GetTopicAttributes` |
| SQS queue | `GetQueueUrl` (`GetQueueAttributes` stays limited to dye-test's own queues) |
| S3 bucket | `HeadBucket` (needs `s3:ListBucket`) |
| DynamoDB table | `DescribeTable` |
| EventBridge bus | `DescribeEventBus` |
| Log group | `DescribeLogGroups` with the name as prefix |
| Each SNS, SQS or EventBridge checkpoint | how it will be watched: directly (with `createTaps`), or through which consumers' logs, found as a run would (§9.9); a checkpoint nothing would see fails |
| HTTP API | a request to `baseUrl`; any response counts as reachable |
| LocalStack | `GET /_localstack/health` on the endpoint |

It prints whether the environment allows `createTaps`, and which permission levels (§16.1) what it checked needs. Where it does, `--probe-taps` also creates and deletes a probe queue (`dyetest-probe-<owner>-…`, tagged like a tap queue, so sweep removes it if doctor dies) to check tap permissions. Given scenario paths, `doctor` doubles as a dry run: it resolves every target and runs the guard without injecting anything.

- **Output:** one line per check (`✓`, `✗`, or `-` for skipped), naming the flows and scenario lines that use each resource, then a count. The exit code is 1 if any check failed.
- **Targets known only during a run,** such as one that uses `${dye}`, are listed as skipped. Flow names in scenarios are covered by checking the flow's own resources.
- **Scenario problems** (what `validate` reports) are failed checks.

### 13.4 `sweep`

Options: `--dry-run`, `--older-than <duration>`, `--all-owners`, `--taps-only`, `--ledger-only`. Behaviour is in §11.3. `--all-owners` without `--older-than`, or both "only" flags, is a usage error (exit 2).

### 13.5 `tail`

`tail` watches a topic or stream live. It uses the same tap machinery as tests, and is the main tool for exploring a pipeline and working out `correlate` paths.

```text
dye tail sns://inventory-events-dev
dye tail kinesis://orders-in-dev --since 10m --partition-key <key>
dye tail logs:///aws/lambda/reserve-stock --since 5m --grep dye-

--match <json>              Only messages matching this (subset match, §7.8)
--correlate <path> --equals <value>
--grep <text>               Only messages whose raw payload contains this text
--paths                     Print every leaf path with its value ($.body.order.id = "…")
--count <n>                 Exit after n messages
--format pretty|json        Default pretty; json prints one observation per line
--since <duration>          Kinesis and log groups: start this far back
--partition-key <key>       Kinesis only: read just the shard for this key
```

- **Output:** messages go to stdout, one per line in `json` format, so `dye tail … --format json | jq` works. The banner and status lines go to stderr.
- **SNS warm-up:** a new SNS tap prints `tap warming up (10s)…` until it's live. Reused taps start immediately. Like any SNS tap, it needs `createTaps` (R9).
- **Reads:** Kinesis reads stay within the read budget (§9.4).
- **Exit:** Ctrl-C releases the tap. Its leased queue stays for reuse.

### 13.6 Exit codes and environment variables

**Exit codes:**

- `0`: everything passed;
- `1`: a scenario failed;
- `2`: usage, config or validation error;
- `3`: credentials or guard refusal;
- `4`: environment not ready (§4.5).

**Environment variables:**

- `DYE_ENV`, `DYE_PROFILE`, `DYE_CONFIG`, `DYE_OWNER`;
- `DYE_SKIP_READY`;
- `DYE_LOG` (`debug` | `info` | `warn`);
- `DYE_TRACE` (`always` | `failures`);
- `DYE_TEST_BROKER` (internal);
- `DYE_CACHE_DIR`, where tap lock files go (default: the user cache directory, §4.1);
- `AWS_ENDPOINT_URL`, used only for LocalStack environments (§5.1).

---

## 14. Reporting

**Console** output when a run passes:

```text
✓ order reserves stock   run=8f2k1q  env=dev  9.8s
  send      put kinesis orders-in-dev        +0ms
  stored    dynamodb orders-dev              +410ms   ±250ms
  reserved  sns inventory-events-dev         +2.1s    Δ1.7s from stored
  stock     GET /skus/{id} (3 tries)         ~+8.9s   ±1s
  cleanup   sku deleted
```

When a run fails:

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

- **JSON reports:** the CLI always writes `.dye/runs/<runId>.json` (or under `--out`, or `report.dir`); tests write it when `report.dir` is set. A report holds the run id, scenario, environment, account, status, timings, every trace entry, matched and near-miss observations, cleanup results, warnings (such as a latency `warnOver`) and errors:

  ```text
  { version: 1, runId, name, scenario?: { name, file }, environment, account, localstack?,
    status, startedAt, durationMs, entries, observations, cleanup, warnings, error?,
    exchanges, ledgerFile? }
  observation: { checkpoint, kind: matched | near-miss | seen, at, body?, attributes?, meta, problem? }
  ```

  - `matched` is what a `reach` returned; `near-miss` is an observation that correlated but failed `match`, with the reason in `problem` (up to five per checkpoint); `seen` is what broke a `never`.
  - `exchanges` are the run's HTTP requests and responses.
  - `--reporter json` also writes `report.json` next to the runs: one entry per scenario, with its status, run id and report file.
- **Errors and reports:** a run that fails throws its error with the trace appended, and the error also carries the run's report, which the CLI's reporters read.
- **JUnit XML** (CLI only): `junit.xml` in the report directory, with one test case per scenario and the scenario's file as its class name. The failure message is the "stuck between" summary, and the trace goes in system-out. Under Vitest or Jest, use the runner's own JUnit reporter; the trace is in the error message.
- **Payloads:** reports include payloads for observations that matched or near-missed (`report.payloads: 'matched'`), or none (`'none'`). With `'none'`, observations keep only their metadata, and exchanges lose their request and response bodies.
- **Logging:** `DYE_LOG=debug` logs every AWS command (name and target, without payloads) and the tap host's activity.

---

## 15. Adapter interface

```ts
interface AdapterContext {
  environment: EnvInfo
  vars: Vars
  awsConfig: AwsClientConfig               // the session's: region, credentials, endpoint
  account: string                          // confirmed by the account guard
  partition: string                        // from the caller identity's ARN
  guard: { assertArn(arn: string): void }
  log: Logger
  clock: Clock
  signal?: AbortSignal                     // the run's, while the test body runs; none in cleanup
}

interface ServiceAdapter {
  service: string                          // 'kinesis'
  scheme: string                           // URI scheme
  resolve(ctx: AdapterContext, name: string): Promise<Resolved>   // name or ARN (§4.4); cached per session
}
interface Resolved { service: string; name: string; target: string; arn?: string; account: string; region: string; fifo: boolean }

interface SourceAdapter extends ServiceAdapter {
  put(ctx: AdapterContext, target: Resolved, input: PutInput): Promise<PutOutcome>
  cleanup?(ctx: AdapterContext, descriptor: CleanupDescriptor): Promise<void>   // also used by sweep
}
interface PutInput { payload: unknown; options: PutOptions; marker: string | false; dye: string }
interface PutOutcome { at?: Timestamp; meta: Record<string, unknown>; cleanup?: CleanupDescriptor }  // at: default request midpoint
interface CleanupDescriptor { service: string; command: string; input: Json }

interface LookupAdapter extends ServiceAdapter {
  lookup(ctx: AdapterContext, target: Resolved, query: LookupQuery): Promise<
    | { found: true; observation: Observation }
    | { found: false; state?: string }     // state feeds near-miss diagnostics
  >
}

interface TapAdapter extends ServiceAdapter {
  identity(target: Resolved, opts: TapOptions): string   // taps with equal identity are shared
  open(ctx: TapHostContext, target: Resolved, opts: TapOptions,
       sink: (o: TapObservation) => void): Promise<TapHandle>   // pushes each decoded observation
  sweep?(ctx: TapHostContext, filter: SweepFilter): Promise<SweepAction[]>
}
interface TapHostContext extends AdapterContext {
  owner: string; hostTag: string; warmupMs: number; pollIntervalMs: number; heartbeatMs: number
  leadMs: number
  since(): number                            // lead before the earliest active run (Kinesis start)
  claim(base: string): Promise<SlotLease>    // lock-file slot (§9.3)
}
interface TapHandle {
  createdAt: number                          // for "tap live 3h12m"
  coversFrom(): number                       // the earliest time it is sure to see a message (§7.5)
  include?(hint: 'all' | { partitionKey: string }): Promise<void>   // Kinesis: shards to read
  watch?(values: readonly string[]): void   // the values runs wait for, so a reader can filter (logs)
  pause(): void; resume(): void              // while no run is active (§9.1)
  stats(): TapStats                          // received, throttles, errors, last error
  release(): Promise<void>                   // stop reading; leased resources stay
}
// TapObservation: an Observation without checkpoint and duplicates, plus a `key` for duplicates.
// It is JSON-safe (Kinesis data as base64), so it crosses the broker socket unchanged.
```

- **Tap checkpoints** carry their tap adapter, as lookups carry theirs.

- **Refs:** the factories in `dye-test/aws` (`kinesis.stream(...)` and so on) return refs, which carry their adapter. So `dye-test` itself never loads the service clients; importing `dye-test/aws` does.
- **Clients:** adapters get every SDK client from one factory, one client per session and service. It adds middleware to each: the allowlist (§1.4), `ExpectedBucketOwner` on every S3 call, and a debug log line per command.
- **Registration:** adapters are registered by URI scheme, and the five built-in ones live in `dye-test/aws`.
- **Rules:** an adapter must follow the hard rules (§1.4) and needs integration tests against LocalStack.

---

## 16. Environment prerequisites and CI

### 16.1 Prerequisites

The services themselves don't change. What the environment needs:

**An IAM role or SSO permission set for test runs**, with up to three levels of permission. Each level ships as an example policy in `docs/iam/` (for account `123456789012`), and `dye init` writes `read` and `write` with your account ids. `dye doctor` says which levels a project needs. Resources are wildcards within each account; narrow them to the resources your tests use.

**Read** (`dye-test-read.json`): watching. Enough for tests whose data goes in through your own API.

| For | Actions | Resources |
| --- | --- | --- |
| The account guard | `sts:GetCallerIdentity` | `*` |
| Kinesis checkpoints | `kinesis:DescribeStreamSummary`, `ListShards`, `GetShardIterator`, `GetRecords` | the streams you watch |
| Log checkpoints | `logs:FilterLogEvents`, `logs:DescribeLogGroups` (for `doctor`) | the log groups you watch |
| Watching through logs (§9.9) | `sns:ListSubscriptionsByTopic`, `sqs:GetQueueUrl`, `events:ListRules`, `events:ListTargetsByRule`, `lambda:ListEventSourceMappings` (`*`), `lambda:GetFunctionConfiguration` | the topics, queues, buses and functions involved |
| Lookups | `s3:GetObject` (also covers `HeadObject`), `s3:ListBucket` (so a missing object is a 404, not a 403; also covers `doctor`'s `HeadBucket`), `dynamodb:GetItem`, `dynamodb:DescribeTable` | the checkpoints |
| `doctor` | `sns:GetTopicAttributes`, `events:DescribeEventBus` | the topics and buses |
| Signed HTTP | `execute-api:Invoke` | the APIs |
| KMS-encrypted resources | `kms:Decrypt` | the keys |

**Write** (`dye-test-write.json`): sending test data, and deleting exactly what dye-test wrote (R6). Creates no infrastructure.

| For | Actions | Resources |
| --- | --- | --- |
| Sources | `kinesis:PutRecord`, `sqs:GetQueueUrl`, `sqs:SendMessage`, `sns:Publish`, `events:PutEvents`, `s3:PutObject`, `dynamodb:PutItem`, `dynamodb:DescribeTable` | the sources you send to |
| Auto-cleanup | `s3:DeleteObject`, `s3:DeleteObjectVersion`, `dynamodb:DeleteItem` | the same sources |
| KMS-encrypted resources | `kms:GenerateDataKey` | the keys |
| S3 ledger (optional) | `s3:GetObject`, `PutObject`, `DeleteObject`, `ListBucket` | the ledger bucket |

**Taps** (`dye-test-taps.json`): only for environments with `createTaps: true`. dye-test's own queues and subscriptions, to watch topics directly.

| For | Actions | Resources |
| --- | --- | --- |
| SNS taps (queues) | `sqs:CreateQueue`, `DeleteQueue`, `GetQueueUrl`, `GetQueueAttributes`, `ReceiveMessage`, `DeleteMessage`, `TagQueue`, `ListQueueTags` | `arn:aws:sqs:<region>:<account>:dyetest-*` |
| | `sqs:ListQueues` | `*` |
| SNS taps (subscriptions) | `sns:Subscribe`, `Unsubscribe`, `GetSubscriptionAttributes`, `ConfirmSubscription`, `ListSubscriptionsByTopic` | the topics you watch |

The tap queue's policy is set when it's created, so `sqs:SetQueueAttributes` isn't needed. All three levels are checked against real AWS in M6.

**Topic policies.** Subscribing to a topic in the same account works with IAM alone, unless the topic policy explicitly denies it. A topic in another account needs its policy to allow `sns:Subscribe` for the test role.

**Network.** The machine running tests must be able to reach every HTTP API it calls, for example over a VPN, or by running CI inside the VPC.

### 16.2 Running in CI

dye-test works the same on GitHub Actions and GitLab CI. `dye init --ci github|gitlab` writes a starting template.

| | GitHub Actions | GitLab CI |
| --- | --- | --- |
| **AWS credentials** | OIDC with `aws-actions/configure-aws-credentials`, which puts credentials in the environment. | OIDC with `id_tokens`: write the token to a file and set `AWS_WEB_IDENTITY_TOKEN_FILE` and `AWS_ROLE_ARN`. The SDK picks this up natively. |
| **Private APIs** | GitHub-hosted runners are on the public internet. Private APIs need runners inside the VPC: self-hosted, or AWS CodeBuild-hosted runners **(verify)**. | Same constraint. Runners on EC2 inside the VPC are common. |
| **Test reports** | `--reporter junit`, shown with a test-report action. Upload `.dye/runs/` as an artifact. | `--reporter junit` with `artifacts:reports:junit` shows results in the merge request. Upload `.dye/runs/` as an artifact. |
| **LocalStack** | A `services:` container or `docker compose up` in a step; endpoint `http://localhost:4566`. | `services:` with `alias: localstack`, plus `AWS_ENDPOINT_URL=http://localstack:4566`. |

Both platforms need the following:

- **Owner:** set `DYE_OWNER=ci`.
- **Ledger:** runners are ephemeral, so the local ledger disappears with them. Use the S3 ledger (§11.2), and a scheduled job running `dye sweep --all-owners --older-than 6h`.
- **Tap warm-up:** each job creates fresh taps, which costs one warm-up per SNS topic (about 10 s). Sweep removes them afterwards.
- **Readiness:** if the pipeline deploys before testing, add a readiness check (§4.5) so tests wait for the new version.
- **Timeouts:** the job timeout must exceed the scenario timeout plus cleanup.
- **Concurrency:** concurrent pipelines are safe by design (§12).
- **LocalStack:**
  - Pin a 4.x LocalStack tag; releases from 2026.03 onwards need an auth token.
  - If the system under test includes Lambdas, LocalStack needs access to a Docker daemon to run them. That's straightforward in a GitHub compose step, and more involved on GitLab (Docker-in-Docker).
  - Deploying the system into LocalStack is the pipeline's job, not dye-test's (§1.3).

---

## 17. Defaults

| Setting | Default |
| --- | --- |
| `reach` / `eventually` `within` | 30 s |
| Run / scenario timeout | 5 min |
| Lookup poll interval (when `interval` isn't set) | 250 ms, ×1.5, max 2 s |
| `eventually` interval (when `interval` isn't set) | 500 ms, ×1.5, max 5 s |
| Any `interval` that is set | fixed, no backoff |
| Readiness check | every 5 s, for up to 10 min |
| HTTP request timeout | 10 s |
| AWS SDK connection timeout (dye-test's own clients; the SDK retries it) | 5 s |
| SNS tap receive | 20 s long poll, 10 messages |
| SNS tap queue | retention 300 s, visibility 30 s, SSE-SQS |
| SNS tap warm-up (new subscription) | 10 s on real AWS (to be measured, §20); 1 s on emulators |
| SNS tap receive visibility | 5 s per receive |
| Tap heartbeat | 5 min |
| Tap `maxIdle` | 2 h |
| Kinesis tap poll interval | 2 s per shard |
| Logs tap poll interval | 2 s per log group |
| Logs tap overlap between polls, for late lines | 60 s (to be measured, M6) |
| Kinesis tap / `reach` window start | 5 s before run start |
| Unmatched-observation ring buffer | 2 min or 5,000 per tap |
| Cleanup timeout | 30 s per entry, 2 min total |
| `cleanupFailures` | `warn` |
| Ledger sweep `maxAge` | 1 h |
| Automatic sweep | `taps` |
| Scenario files (`dye run` with no paths) | `**/*.dye.yaml`, excluding `node_modules` |
| CLI concurrency | 4 |
| Dye format | `dye` |
| Marker | on |

---

## 18. Testing dye-test

- **Unit** (no network):
  - paths, matchers, durations and interpolation;
  - config layering and profile detection against sample `~/.aws/config` files;
  - schema validation and error positions;
  - trace deltas and precision, and cleanup order;
  - ledger replay and Kinesis shard hashing;
  - tap-host matching, ring buffer and near-miss detection;
  - adapters, using `aws-sdk-client-mock`.
- **Integration** (LocalStack, via docker-compose):
  - Pin a 4.x LocalStack tag; releases from 2026.03 onwards need an auth token.
  - Each adapter.
  - Taps tested with native SNS → SQS wiring, so no Lambdas are needed.
  - Two processes on one topic at the same time, both passing. Child processes run the TypeScript sources with `node --import jiti/register`.
  - A process killed mid-run, then sweep.
  - A nested Vitest run sharing one tap through the broker, in both pools.
  - Guard refusals.
- **Hard rules:** a test-only SDK middleware records every command and fails the test on anything §1.4 forbids. Examples: `SetQueueAttributes` on a queue not named `dyetest-*`, or `PutBucketNotificationConfiguration` on any bucket.
- **E2E** (real AWS sandbox account):
  - `examples/reference-stack` is a CDK app of the reference pipeline. It uses one-shard provisioned streams and has deploy/destroy scripts; destroy it when idle.
  - Runs the full reference flow in TypeScript and YAML, and the SSO sign-in path.
  - Measures SNS subscription warm-up.
  - Run manually, and nightly through a GitHub Actions OIDC role.

---

## 19. Milestones

Each milestone ends with its exit check passing in CI.

| # | Scope | Exit check |
| --- | --- | --- |
| **M0** Scaffold | Package layout, tsdown, Vitest, Biome, Changesets, GitHub Actions, LocalStack docker-compose (pinned 4.x), LICENSE, CONTRIBUTING | CI green on a trivial test |
| **M1** Core + HTTP | Config, `.dye/` and layering; environment selection; credentials with profile detection; account guard; readiness gate; `login` and `env`; run context; ids and dyes; durations, paths, matchers; `eventually` (fixed and backoff intervals); cleanup registry; fixtures and local ledger; trace and console output; error formatting; HTTP client with SigV4; `run.fetch`; `dye.run()` | A TypeScript test creates a fixture over HTTP, `eventually`-asserts, cleans up and prints a trace, against a local HTTP stub. It also does the same through an openapi-fetch client using `run.fetch` |
| **M2** AWS sources + lookups | Resource resolution and ARN guard; command allowlist middleware; Kinesis, SQS, SNS, S3 and DynamoDB puts (S3 and DynamoDB auto-cleanup; ledger descriptors); Kinesis readback; DynamoDB and S3 lookups; `run.aws.config` | LocalStack integration tests for every adapter |
| **M3** Taps | Tap host; SNS tap (create, lease, lock, heartbeat, warm-up, confirm, FIFO, prefix filter); Kinesis tap (shard selection, read budget, backoff, resharding); ring buffer and near misses; `never`; sweep of taps and ledger (`dye sweep`); `dye tail`; broker with Vitest and Jest setups | Two concurrent processes on one topic both pass on LocalStack; a killed run is cleaned up by sweep; `tail` shows live messages; Vitest workers share one tap through the broker. (Measuring warm-up on real AWS moved to M6.) |
| **M4** YAML + CLI | Schema (zod → JSON Schema); loader with line/column errors; interpolation; every step type, including `aws`, `run` and nested `eventually`; reserved OpenAPI syntax rejected with a clear message; flows from YAML; `run`, `validate`, `doctor`, `init` (with CI and LocalStack templates); the example IAM policy file; JSON and JUnit reporters; `yamlSuite`; S3 ledger | The README's YAML example runs against LocalStack through the CLI, on GitHub Actions (GitLab CI is checked by the user) |
| **M5** Observe without creating, EventBridge, alpha | `createTaps` off by default (R9); CloudWatch Logs checkpoints; taps falling back to logs found by read-only discovery; EventBridge sources and rule taps; Linux, macOS and Windows; three permission levels; README, user guide and `SKILL.md`; `0.1.0-alpha.0` ready to publish ([plan](plans/m5.md)) | The packed package installs and passes the smoke test; on LocalStack, an SNS checkpoint with `createTaps` off is seen through its consumer's logs, and EventBridge puts and taps work |
| **M6** Prove + release | Feedback from alphas used on a real pipeline; reference stack; real-AWS e2e suite, including measuring SNS warm-up and comparing Live Tail with `FilterLogEvents`; the IAM levels checked on real AWS; publish 0.1.0 | Reference flow passes on real AWS in TypeScript and YAML |

**0.2:** OpenAPI operation calls in YAML (§8.2), with optional response checking against the schema.

**After that, roughly in priority order:**

- EventBridge: a `PutEvents` source, and a tap made of a temporary rule plus a temporary SQS target;
- SQS dead-letter-queue peek checkpoint (opt-in);
- DynamoDB Streams checkpoint;
- Kinesis enhanced fan-out taps;
- latency sampling over many runs (`dye.many(n, flow, fn)`, giving per-hop p50/p95/p99);
- OpenTelemetry span export;
- an X-Ray trace source;
- an Aurora Data API checkpoint plugin;
- Vitest/Jest matchers;
- a generated API client registered in config, so `run.api.<name>` is the typed client;
- native SSO device-code login;
- a user-wide config file, if per-project `.dye/local.json` turns out to be repetitive.

**Commands deliberately left out of 0.1**, to add once someone has needed them more than once:

- `dye send <target> --follow`: one-shot inject and show where it goes. A three-line YAML scenario does this today.
- `dye show <runId>`: reprint a past trace. The JSON is already in `.dye/runs/`.
- `dye iam-policy`: generate a least-privilege policy from the resources actually used. 0.1 ships a static example.
- Secret lookups in YAML (`${ssm:…}`, `${secret:…}`) and OAuth client-credentials auth. CI already provides secrets as environment variables, so `${env.*}` covers 0.1.
- Parameterised scenarios (`matrix:`), `--watch`, HTML reports.

---

## 20. Open questions

1. **SNS warm-up:** how long until a new SQS subscription reliably receives messages? Measure on real AWS in M6 (moved from M3, which had no sandbox account), then set `taps.warmup`.
2. ~~**Broker address:** does `DYE_TEST_BROKER`, set in global setup, reach Vitest (threads and forks pools) and Jest workers? If not, use Vitest `provide` plus a Jest-specific mechanism.~~ **Answered in M3:** yes for Vitest's forks and threads pools, checked by a nested Vitest run in the exit test, and for Jest 30, checked by hand against the built CommonJS package.
3. **LocalStack 4.x fidelity:** message-body filter policies, FIFO topic subscriptions, `ListShards` filters. **Found in M2:**
   - LocalStack 4.14 accepts `ExpectedBucketOwner` but doesn't enforce it: a wrong owner gets 404 rather than 403. So the owner check is only proven on real AWS (M6).
   - Kinesis readback with `AT_SEQUENCE_NUMBER` works.
   - Publishing to SNS FIFO topics works.
   - S3 conditional writes (`IfNoneMatch: '*'`) are refused for an existing key, as on AWS.
   - DynamoDB accepts a table ARN as `TableName`.
   **Found in M3:**
   - SNS message-body filter policies (`FilterPolicyScope: MessageBody`) work.
   - The SQS envelope carries `Timestamp`, `MessageId`, `MessageAttributes` and, for FIFO topics, `SequenceNumber`; FIFO topics deliver to FIFO queues.
   - `GetSubscriptionAttributes` still describes a subscription after its topic is deleted (AWS answers NotFound), so taps check a reused subscription with `ListSubscriptionsByTopic`.
   - An aborted long poll can still take the next message, which then stays invisible for the visibility timeout. Taps ask for 5 s per receive.
   - `ListShards` with a `FROM_TIMESTAMP` filter and `AT_TIMESTAMP` iterators work.
   - `UpdateShardCount` reshards as AWS does: the parent closes, and its children name it as `ParentShardId`.
   **Found before M5:**
   - EventBridge `PutEvents` on a custom bus works, and a rule delivers to an SQS target (M5 step 2).
   - CloudWatch Logs `FilterLogEvents` works by `logGroupName`, but LocalStack doesn't accept a name as `logGroupIdentifier` (AWS does), and it ignores `filterPattern`, returning every line. So the logs tap's AWS-side filter is only checked on real AWS (M6); its correctness never depends on it. Live Tail isn't supported (M5 step 3).
   - Lambda `CreateFunction` works without Docker (the function stays `Pending`), and `GetFunctionConfiguration` (with a custom `LoggingConfig.LogGroup`), `ListEventSourceMappings` by queue and Lambda subscriptions to topics all work, so discovery is tested end to end. `DeleteFunction` fails on a function that never became active (M5 step 4).
   - LocalStack lets a queue be recreated straight after it's deleted; AWS refuses for 60 s (`QueueDeletedRecently`). Taps skip such names (§9.3), which only unit tests can check here.
4. ~~**Kinesis readback:** should it be on by default? It costs two read calls on the source stream per put.~~ **Settled in M3:** on by default. It is one read per put on the put's own shard, outside the taps' continuous budget, and falls back to local time when throttled; `readback: false` turns it off. Confirm with real-AWS numbers in M6.
5. **Marker default:** should it be on? Some consumers validate message attributes strictly.
6. **YAML flows:** should YAML be able to define flows, so YAML-only users can share names? Not in 0.1.0.
7. ~~**Windows:** WSL is the supported path for 0.1.0. Is native Windows needed?~~ **Settled in M5:** yes. 0.1.0 runs natively on Windows, as well as Linux and macOS. CI runs lint, typecheck, unit tests, the build and the smoke test on all three, and has passed on all three since 699bb3d; integration tests run on Linux, since LocalStack needs Linux containers. On Windows, LocalStack runs in WSL2 or Docker Desktop.
8. ~~**Real-AWS endpoint override:** what is the cleanest way to stop SDK v3 applying `AWS_ENDPOINT_URL` and `AWS_ENDPOINT_URL_*` for real-AWS environments (§5.1)?~~ **Resolved in M1:** the client option `ignoreConfiguredEndpointUrls: true`. An integration test confirms a real-AWS environment never reaches LocalStack, even when `AWS_ENDPOINT_URL` points at it.
9. **CI runners in a VPC:** confirm which managed options (for example AWS CodeBuild-hosted runners) currently support GitHub Actions and GitLab, for the CI docs.

---

## 21. Decision log

| Decision | Reason |
| --- | --- |
| Zero changes to the system under test is the top goal | It is what teams need to adopt the tool on existing systems, and it separates dye-test from tools that deploy into the stack. |
| The run context API is the shared layer, and YAML is interpreted onto it | TypeScript tests depend on closures and `expect`; a forced data model would weaken them. |
| YAML ships in 0.1.0 | Quick, temporary tests, and teams that don't write TypeScript can use it through the CLI. |
| Subset matching plus a small set of operators; no expression language | Predictable, works with a schema, and covers most needs. TypeScript and `run:` steps cover the rest. |
| Never filter SNS on per-run values | Filter policy changes take up to 15 minutes to take effect. |
| Taps leased per host and reused across invocations | Avoids warm-up and queue churn on every local run. |
| Broker shared across test workers | Several consumers on one queue would take each other's messages. |
| Poll S3; never touch bucket notifications | Changing them replaces the whole configuration and conflicts with infrastructure-as-code. |
| Bounded Kinesis reads; shard selection by partition key | Reads are shared with the application's own consumers. |
| Named fixtures plus a ledger | In-process closures can't be replayed after a crash. |
| SSO via `aws sso login` plus the SDK's token cache | Easy switching between accounts with no custom auth code. |
| Account in config and in the allowlist; ARNs checked too | Protects against copy-paste mistakes and against roles that can reach other accounts. |
| TypeScript | AWS SDK v3, Node's async I/O for many concurrent pollers, and the serverless ecosystem. YAML and the CLI cover other languages. |
| One package with subpath exports; core free of AWS imports | Simple now; can be split later without breaking users. |
| MIT | Permissive, the npm norm, and the shortest licence. |
| One entry point, `dye.run(flow?, fn)` | One way to start a run. Flow names are typed, flow taps open before fixtures, and the namespace leaves room for `dye.many`. |
| LocalStack supported; dye-test's own CI pins 4.x | LocalStack releases from 2026.03 onwards need an auth token. |
| `AWS_ENDPOINT_URL` honoured for LocalStack only | CI can move the LocalStack host without config edits; real-AWS runs can't be redirected by a stray variable. |
| Committed `dye.config.ts`, gitignored `.dye/` for machine-local files | One `.gitignore` line, no risk of committing run reports that contain payloads, and the shared config is easy to find. |
| Short names: `dye` CLI, `dye.config.ts`, `.dye/`; package stays `dye-test` | Quicker to type. The npm name `dye` is taken, so first-run docs use `npx dye-test init`. |
| No user-wide config file in 0.1 | `~/.aws/config` plus profile detection covers the main personal setting; environment variables cover the rest. Can be added later without breaking anything. |
| Profiles detected by account id | The team commits account ids, not personal profile names, so most people need no extra setup. |
| Readiness gate per environment | A finished deploy doesn't mean the new version is serving; testing the old version gives misleading results. |
| A set `interval` is fixed; `eventually` can wrap any step | "Poll this every second until X" is a common need, and shouldn't be limited to HTTP. |
| Eight CLI commands in 0.1, with `tail` the only extra | Keep the surface small until real use shows what's missing. `tail` reuses the tap code and is how people find `correlate` paths. |
| `run.fetch` in 0.1; OpenAPI operation calls in YAML in 0.2, syntax reserved | Generated TypeScript clients work straight away at almost no cost. YAML OpenAPI calls are a convenience, not a capability, and are the largest piece of new work. |
