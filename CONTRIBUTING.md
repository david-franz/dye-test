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
