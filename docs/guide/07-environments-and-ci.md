# 7. Environments, sign-in and CI

## Environments

`dye.config.ts` lists your environments. Each is one of three kinds:

- **LocalStack:** `localstack: true`. The endpoint is `localstack.endpoint`, else `AWS_ENDPOINT_URL`, else `http://localhost:4566`.
- **Another emulator:** `endpoint: 'http://…'`.
- **Real AWS:** `accountId`, which must also be in `allowedAccounts`.

```ts
environments: {
  local:   { region: 'us-east-1', localstack: true, createTaps: true, vars: { stage: 'local' } },
  dev:     { region: 'ap-southeast-2', accountId: '111111111111', vars: { stage: 'dev' } },
  staging: {
    region: 'ap-southeast-2',
    accountId: '222222222222',
    role: 'TestRunner',
    vars: { stage: 'staging' },
    ready: [{
      name: 'inventory is running this commit',
      call: 'GET /version', api: 'inventory',
      expect: { status: 200, body: { commit: process.env.CI_COMMIT_SHA ?? { $any: true } } },
    }],
  },
},
defaultEnvironment: 'local',
allowedAccounts: ['111111111111', '222222222222'],
```

`vars` are free-form values for names and URLs: `${vars.stage}` in YAML, `({ vars }) => …` in TypeScript.

**Choosing one**, first match wins: `--env`, then `DYE_ENV`, then `.dye/state.json` (set with `npx dye env use staging`), then `defaultEnvironment`.

**Readiness checks** (`ready`) run once, before any test: each is polled every 5 s for up to 10 min. In CI, a finished deploy doesn't mean the new version is serving, and testing the old one gives misleading results. `--skip-ready` or `DYE_SKIP_READY=1` skips them.

## Credentials

The config names accounts, not AWS profiles, because everyone names their profiles differently. For each environment, the first of these that applies wins:

1. **LocalStack:** fixed test credentials.
2. **Credentials in the environment:** `AWS_ACCESS_KEY_ID`, a web identity token file, or container credentials. This is the CI path.
3. **A named profile:** `--profile`, then `DYE_PROFILE`, then `.dye/local.json`.
4. **A detected profile:** the profile in `~/.aws/config` whose SSO account (or role ARN) is the environment's account. If several match, the environment's `role` or `profile` picks one; otherwise dye-test lists them and shows the line to add to `.dye/local.json`.

`.dye/local.json` holds personal settings only, never anything that changes how tests behave:

```json
{ "owner": "dfranz", "profiles": { "222222222222": "acme-staging-admin" } }
```

For a real-AWS environment, dye-test ignores `AWS_ENDPOINT_URL`, so a variable left over from LocalStack work can't redirect a real run, and says so.

## Signing in

With IAM Identity Center (SSO) set up by `aws configure sso`, sign in with:

```sh
npx dye login dev       # runs: aws sso login --profile <dev's profile>
npx dye env             # shows the environment, profile and identity
```

One sign-in covers every account the SSO session can reach. An expired session fails at once, before any step, with the command to run.

## CI

`npx dye init --ci github` or `--ci gitlab` writes a starting workflow.

| | GitHub Actions | GitLab CI |
| --- | --- | --- |
| Credentials | OIDC, with `aws-actions/configure-aws-credentials` | OIDC, with `id_tokens`, `AWS_WEB_IDENTITY_TOKEN_FILE` and `AWS_ROLE_ARN` |
| Reports | `--reporter junit`, with a test-report action | `--reporter junit`, with `artifacts:reports:junit`, shown in the merge request |
| LocalStack | `docker compose up` in a step, at `localhost:4566` | a `services:` entry with `alias: localstack`, and `AWS_ENDPOINT_URL=http://localstack:4566` |

In CI:

- Set **`DYE_OWNER=ci`**, so CI's resources and ledgers are told apart from people's.
- Use the **S3 ledger** (`ledger: { s3: { bucket } }`), since runners are thrown away with their local files, and a scheduled job running `npx dye sweep --all-owners --older-than 6h` to clean up after crashed jobs.
- Add a **readiness check** if the pipeline deploys first.
- Make the job's timeout longer than the scenarios' timeout plus cleanup.
- **Private APIs** need runners that can reach them, such as runners inside the VPC.

Concurrent pipelines are safe: each run only sees its own dye.

## Linux, macOS and Windows

dye-test runs on all three, natively. On Windows, LocalStack runs in Docker Desktop or inside WSL2, and either way is reached at `http://localhost:4566`. dye-test's files live in the usual place for each platform: tap lock files in `~/Library/Caches/dye-test` (macOS), `~/.cache/dye-test` (Linux) or `%LOCALAPPDATA%\dye-test\Cache` (Windows), or `DYE_CACHE_DIR`.

## Environment variables

| Variable | |
| --- | --- |
| `DYE_ENV`, `DYE_PROFILE`, `DYE_CONFIG` | the environment, profile and config file |
| `DYE_OWNER` | who owns runs and resources (default: your OS user name) |
| `DYE_SKIP_READY` | skip the readiness checks |
| `DYE_LOG` | `debug` logs every AWS command dye-test sends (not payloads); also `info`, `warn` |
| `DYE_TRACE` | `always` or `failures`: when `dye run` prints traces |
| `DYE_CACHE_DIR` | where tap lock files go |
| `AWS_ENDPOINT_URL` | LocalStack's endpoint, for LocalStack environments only |

Next: [Cleanup and sweep](08-cleanup.md).
