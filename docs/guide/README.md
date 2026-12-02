# dye-test user guide

This guide explains how to use dye-test and how it works. It's for developers who write end-to-end tests for event-driven systems on AWS, in YAML or TypeScript.

You don't need to know AWS in depth. Wherever dye-test's behaviour depends on how an AWS service works, there's a collapsible **How this works in AWS** section that explains it. Skip them on a first read; open them when something surprises you.

> **Status:** 0.1.0 alpha. Everything here runs against LocalStack in dye-test's own tests. Real-AWS use is being proven now, so expect rough edges, and please report them (see [Troubleshooting](10-troubleshooting.md#reporting-a-problem)).

## Chapters

1. [Concepts](01-concepts.md): dyes, sources, checkpoints, flows, fixtures and the trace.
2. [Getting started](02-getting-started.md): install, set up a project, and run a first scenario on LocalStack.
3. [Writing YAML scenarios](03-yaml.md): steps, targets, `${…}` values, fixtures and assertions.
4. [Writing TypeScript tests](04-typescript.md): flows, fixtures, `dye.run`, and Vitest and Jest.
5. [Watching your pipeline](05-watching.md): every way dye-test can see the dye pass, and what each one costs.
6. [Permissions and safety](06-permissions.md): the three permission levels, `createTaps`, and what dye-test never does.
7. [Environments, sign-in and CI](07-environments-and-ci.md): accounts, profiles, SSO, readiness checks, GitHub Actions and GitLab.
8. [Cleanup and sweep](08-cleanup.md): what dye-test deletes, the ledger, and recovering from crashed runs.
9. [Reading results](09-reading-results.md): traces, "stuck between", near misses and reports.
10. [Troubleshooting](10-troubleshooting.md): common problems, and how to report one.

## Where else to look

- The [README](../../README.md) is the short overview.
- The [specification](../SPEC.md) is the full design, for people working on dye-test itself. When this guide and the spec disagree, the spec is right; please report it.
- `npx dye <command> --help` lists every command's options.
