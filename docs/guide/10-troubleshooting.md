# 10. Troubleshooting

## Common problems

**`No AWS profile found for account 111111111111`.** dye-test looks for a profile in `~/.aws/config` whose SSO account or role is the environment's account. Run `aws configure sso` to add one, or name an existing profile in `.dye/local.json`: `{ "profiles": { "111111111111": "my-profile" } }`.

**`AWS SSO session … has expired`.** Run `npx dye login <env>`.

**`Environment "dev" expects account 111111111111, but the credentials are for account 222222222222`.** The account guard stopped the run before it did anything. Check which profile is in use (`npx dye env`), or pass `--profile`.

**`… was denied on …`.** The test role is missing a permission; the message names the action. See [Permissions and safety](06-permissions.md), and run `npx dye doctor` to check them all at once.

**`dye-test can't watch sns … here: createTaps is off, and it found no consumer whose logs see it`.** The topic's subscribers are ones dye-test can't read: HTTPS endpoints, a queue no Lambda reads, a function in another account. Name the log groups that do see the messages with `logs:` on the checkpoint, or allow `createTaps` on the environment. [Watching your pipeline](05-watching.md#sns-topics) explains both.

**A checkpoint seen through logs times out, but the consumer did run.** The consumer may not log the dye, or only logs some fields. Look at what it logs with `npx dye tail logs://<group> --since 10m`. If the line has the dye but not the whole event, `match` can't be checked; drop the `match`, or check the result downstream instead.

**`never … is inconclusive`.** Either the tap wasn't watching for the whole window, or the checkpoint is seen through logs, where a missing line proves nothing. Allow `createTaps` to watch the topic directly, or check something downstream with `reach`.

**`The tap on … only sees messages from +12s, but this run's first fixture or put was at +0ms`.** A new SNS tap queue wasn't live before the run acted, so it could have missed the message. Put the checkpoint in the flow, or call `await run.tap(checkpoint)` before the put or fixture.

**`… already exists, and dye-test doesn't overwrite data it didn't write`.** An S3 object or DynamoDB item with that key is already there. Put a dye in the key, so each run writes its own.

**A reach on S3 fails at once with 403.** Grant `s3:ListBucket`: without it, S3 answers 403 for an object that isn't there yet.

**Every integration test times out against LocalStack.** Restart it (`docker compose down && docker compose up -d --wait`). A LocalStack that has been up for hours can stall. On macOS, a machine that has been up for months can run out of network connections; a reboot clears it.

**`npx dye` runs something else.** The npm package `dye` is another project. Install dye-test in the project first, or use `npx dye-test`.

## Seeing more

- `DYE_LOG=debug` logs every AWS command dye-test sends, with its target but never its payload, and what its taps are doing.
- `npx dye doctor e2e` checks every resource the scenarios use, and how each checkpoint will be watched, without sending anything.
- `.dye/runs/<run id>.json` has the full record of a run.

## Reporting a problem

dye-test is in alpha, so problems are expected, and reports are how it gets better. A useful report has:

1. **What you ran:** the scenario or test (with names changed if they're sensitive), and the command.
2. **The console output**, including the trace.
3. **The run's JSON report**, from `.dye/runs/`. Set `report: { payloads: 'none' }` in the config first if message bodies shouldn't leave your environment: the report keeps the timings, ids and errors.
4. **`DYE_LOG=debug` output** for the run, if it's about AWS calls or taps.
5. **`npx dye doctor` output** for the environment.
6. Your **dye-test version** (`npx dye --version`), Node version and platform.
