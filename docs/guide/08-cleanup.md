# 8. Cleanup and sweep

A run deletes what it created when it ends, whether it passed, failed or timed out. If a run is killed before it can, `dye sweep` finishes the job later.

## What a run cleans up

| Created by | Cleaned up how |
| --- | --- |
| A fixture | its `delete` hook, with the data `create` returned |
| An S3 put | `DeleteObject` with the exact version written, so a versioned bucket keeps no trace |
| A DynamoDB put | `DeleteItem` by the item's exact key |
| `run.onCleanup(fn)` or YAML `cleanup:` steps | your code |
| Kinesis, SQS, SNS and EventBridge puts | nothing: the records and messages can't be deleted, or belong to the services consuming them |

Cleanup runs newest first. Each entry has 30 s, and the whole cleanup 2 minutes; one failure doesn't stop the rest. Failures are reported, and by default the test still passes (`cleanupFailures: 'fail'` makes it fail). Things your services created from the test data, deep in their own databases, aren't dye-test's to delete; fixtures are how a test cleans up what it set up through your API.

<details>
<summary><strong>How this works in AWS: why some data can't be deleted</strong></summary>

A Kinesis record stays on its shard until the stream's retention period ends; there's no delete. An SNS or EventBridge message isn't stored anywhere once delivered. An SQS message belongs to whoever receives it, and deleting it from your service's queue is exactly what dye-test must never do (R3).

That's fine for tests: each run's data carries its own dye, so leftover records never match another run. It does mean test data flows through every downstream service, including other teams' in a shared environment. dye-test marks what it sends where it can without touching the payload (a `dye-test-run` message attribute on SQS and SNS, S3 metadata, an `x-dye-test-run` HTTP header), so consumers can recognise test data if they want to. `marker: false` turns it off for consumers that reject unknown attributes.

</details>

## The ledger

As soon as a run creates something, it records how to delete it in a ledger: `.dye/ledger/<run id>.jsonl`. When the run's cleanup succeeds, the file is removed. If the process is killed, the file stays, and `dye sweep` replays it.

Fixture deletes are found by the fixture's name, in the modules the config's `fixtures` lists. Inline YAML fixture deletes are stored as the HTTP request itself, already filled in.

In CI, local files disappear with the runner, so keep a copy in S3:

```ts
ledger: { s3: { bucket: 'acme-test-ledgers', prefix: 'dye-test/ledger' } },
```

## `dye sweep`

```sh
npx dye sweep --dry-run                       # list what would be removed
npx dye sweep                                 # your stale taps, and your dead runs' ledgers
npx dye sweep --all-owners --older-than 6h    # everyone's, for a scheduled CI job
```

| What | Removed when |
| --- | --- |
| Tap queues and their subscriptions | yours (or `--all-owners`), idle for 2 h (or `--older-than`), and not in use on this machine |
| Subscriptions whose dye-test queue is gone | on topics the config's flows or tap tags name |
| Ledgers | the run is over an hour old (`sweep.maxAge`) and didn't finish its cleanup |
| Lock files | the process that held them is gone |

`--taps-only` and `--ledger-only` narrow it. Anything that fails gives exit code 1.

An automatic sweep of your own stale taps runs when a test run starts (in `dye run`, `dye tail` and the test runners' global setup), but only in environments with `createTaps`, since elsewhere dye-test made none. `sweep.auto: 'all'` also replays your dead runs' ledgers, and `'off'` turns it off.

Next: [Reading results](09-reading-results.md).
