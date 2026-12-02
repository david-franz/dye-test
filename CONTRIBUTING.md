# Contributing

dye-test isn't open for outside contributions yet. This page is for people working on it now.

The design lives in [docs/SPEC.md](docs/SPEC.md). Read the hard rules (§1.4) before changing anything that calls AWS.

## Setup

You need Node.js 22 or later (`.nvmrc` pins 24) and Docker.

```sh
npm install
npm run check              # lint, typecheck, unit tests, build
```

## Integration tests

Integration tests run against LocalStack, pinned to a 4.x tag in `docker-compose.yml`:

```sh
npm run localstack:up      # starts LocalStack and waits until it's healthy
npm run test:integration
npm run localstack:down
```

Set `AWS_ENDPOINT_URL` if LocalStack is somewhere other than `http://localhost:4566`.

If integration tests start timing out across the board, including ones that only call STS, restart LocalStack (`npm run localstack:down && npm run localstack:up`). A LocalStack that has been up for hours and has served many aborted long polls can stall; a fresh one runs the suite in about 30 s.

## Scripts

| Script | What it does |
| --- | --- |
| `npm run build` | Builds `dist/` with tsdown, and checks the package exports with publint and attw |
| `npm run dev` | Rebuilds on change |
| `npm run typecheck` | Runs `tsc` with no output |
| `npm run lint` / `npm run lint:fix` | Biome lint and format check / apply fixes |
| `npm test` / `npm run test:watch` | Unit tests |
| `npm run test:integration` | Integration tests (needs LocalStack) |
| `npm run smoke` | Packs the built package, installs it into a new project, and checks the entry points, `init`, `validate`, and `dye run` against LocalStack if it's up. Run `npm run build` first |
| `npm run schema` | Regenerates the committed `schema/scenario.json` and the example IAM policies in `docs/iam/`; unit tests fail when any is stale |

## Rules worth knowing

- Code in `src/core/` must not import `@aws-sdk/*`. Biome enforces this.
- Every hard rule in spec §1.4 needs a test.
- Run `npm run changeset` for any change users will notice, and describe it in a sentence.

## Releasing

dye-test is in prerelease mode (`.changeset/pre.json`): versions are `0.1.0-alpha.N`, published under npm's `next` tag, so `npm install dye-test` doesn't pick them up by accident.

Releases are published from GitHub Actions (`.github/workflows/release.yml`), never from a laptop, so every version carries a [provenance statement](https://docs.npmjs.com/generating-provenance-statements): a signed record, shown on npmjs.com, of the commit and workflow that built it. Provenance needs the repository to be public.

For each change users will notice, run `npm run changeset` and describe it in a sentence. Then, to publish an alpha:

1. `npx changeset version` bumps the version (`0.1.0-alpha.1`, …) and updates `CHANGELOG.md`. Commit and push it, and wait for CI to pass on Linux, macOS and Windows.
2. In GitHub, **Actions → Release → Run workflow**, with tag `next`. It runs the integration tests against LocalStack, then `npm publish --provenance`, whose `prepublishOnly` runs `npm run check` and `npm run smoke` first.
3. Check it: `npm view dye-test dist-tags`, the provenance section on the package's npmjs.com page, and `npm install --save-dev dye-test@next` in a scratch project.

**The first publish** needs a token, because npm only lets you set up trusted publishing for a package that already exists:

1. Make the GitHub repository public.
2. On npmjs.com, create a granular access token that can publish (it can't be limited to a package that doesn't exist yet; give it a short expiry), and add it to the repository's secrets as `NPM_TOKEN`.
3. Run the Release workflow as above.
4. On the package's settings page on npmjs.com, add a trusted publisher: GitHub Actions, repository `david-franz/dye-test`, workflow `release.yml`, environment `npm`. Then delete the token on npmjs.com, delete the `NPM_TOKEN` secret, and remove the `NODE_AUTH_TOKEN` line from the workflow. From then on, releases need no token at all.

`npm publish --dry-run --tag next` locally shows what would go up, without publishing.

For 0.1.0 itself (M6): `npx changeset pre exit`, `npx changeset version`, remove `"tag": "next"` from `publishConfig`, and run the Release workflow with tag `latest`.
