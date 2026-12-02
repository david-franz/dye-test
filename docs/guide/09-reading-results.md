# 9. Reading results

## The trace

Every run prints a trace: one line per step, with when the dye got there.

```text
✓ order reserves stock   run=8f2k1q  env=dev  9.8s
  send      put kinesis orders-in-dev        +0ms
  stored    dynamodb orders-dev              +410ms   ±250ms
  reserved  sns inventory-events-dev         +2.1s    Δ1.7s from stored
  stock     GET /skus/{id} (3 tries)         ~+8.9s   ±1s
  cleanup   sku deleted
```

- **Times** are relative to the run's first put. They come from AWS where AWS gives one (Kinesis arrival time, SNS publish time, a log line's timestamp); otherwise from this machine.
- **`±`** is how precise a time is, shown when it's 100 ms or more: a lookup is only as precise as its poll interval, and S3 only records whole seconds.
- **`~`** marks an approximate time: one from a different clock than the first put's (this machine's against AWS's), or a checkpoint seen through a consumer's logs.
- **`Δ1.7s from stored`** is the hop time from the checkpoint named in `after`.
- **`(3 tries)`** is how many attempts a lookup or `eventually` took.
- A checkpoint seen through logs has `(via logs)` in its label, and a line under it naming the log groups and why each sees it.

On LocalStack, the trace says "timings don't reflect AWS": everything is local and nearly instant.

`dye run --trace failures` prints traces only for failing scenarios.

## When a run fails

This scenario puts an order whose id is at `$.body.order.id`, but waits for it at `$.body.orderId`:

```text
✗ a wrong correlate   run=5pxj4p  env=local  failed after 4.6s
  stuck between sent and seen
  LocalStack: timings don’t reflect AWS

  stream    aws kinesis CreateStream                  ~-588ms
  ready     aws kinesis DescribeStreamSummary (2 tries)  ~-53ms   ±514ms
  sent      put kinesis orders-5pxj4p                 +0ms
  seen      kinesis orders-5pxj4p                     not reached within 4s
            tap live 4s · 1 message seen · 0 matched $.body.orderId
            near miss: dye found at $.body.order.id in 1 message, check `correlate`
  cleanup1  aws kinesis DeleteStream                  ~+4s
  cleanup   cleanup1
  error: step seen (e2e/miss.dye.yaml:12:5): reach "seen" not reached within 4s
```

**"Stuck between sent and seen"** names the last checkpoint the dye reached and the first it didn't. That's the hop to look at.

Under the failed step, dye-test says what it saw instead:

| Line | Means |
| --- | --- |
| `tap live 4s · 1 message seen · 0 matched $.body.orderId` | how long the tap has been watching, how many messages went past in the run's window, and how many had the dye where `correlate` says |
| `near miss: dye found at $.body.order.id in 1 message, check correlate` | the dye is in the messages, at another path: `correlate` is probably wrong |
| `near miss: 2 messages matched $.body.orderId but not match: body.type: expected StockReserved, got StockRejected` | the dye arrived, but the message didn't fit `match`; maybe a different event type, or a real bug |
| `silent tap: no messages during the window` | nothing at all arrived: the source was idle, or the tap isn't receiving (permissions, a subscription filter) |
| `throttled: 3 reads refused` | Kinesis or CloudWatch Logs refused reads; this may be slowing your application too |
| `tap errors: 2, last: …` | reads failed, with the last error |
| `last state: found, but body.status: expected STORED, got PENDING` | a lookup found the item, but it didn't fit yet |

`dye tail` is the quickest way to see what's actually on a topic, stream or log group, and to find the right `correlate` path:

```sh
npx dye tail kinesis://orders-in-dev --paths     # every leaf path in each message, with its value
npx dye tail sns://inventory-events-dev --grep dye-   # only messages containing "dye-"
npx dye tail logs:///aws/lambda/reserve-dev --since 5m
```

## Errors in TypeScript tests

A failing `dye.run` throws a `DyeError` whose message ends with the trace, so Vitest and Jest show it with their own diff. An `expect` that fails inside `run.eventually` is retried until the deadline, then thrown with the number of attempts and the last HTTP request and response.

## Reports

`dye run` writes a JSON report for every run to `.dye/runs/<run id>.json` (or `--out`, or `report.dir`). It holds the trace entries, the observations that matched or nearly matched, the run's HTTP requests and responses, cleanup results and warnings. `report.payloads: 'none'` keeps only metadata: no message bodies, no request or response bodies. That's useful for reports you share.

`--reporter junit` also writes `junit.xml`, one test case per scenario, with the "stuck between" line as the failure message and the trace in `system-out`. GitHub and GitLab both show these. `--reporter json` writes `report.json`, a summary of every scenario.

## Exit codes

| Code | Means |
| --- | --- |
| 0 | everything passed |
| 1 | a scenario failed (or `doctor` or `sweep` found a problem) |
| 2 | a usage, config or scenario error; nothing ran |
| 3 | credentials, or the account guard refused |
| 4 | a readiness check never passed |
| 130 | interrupted with Ctrl-C (cleanup still ran) |

Next: [Troubleshooting](10-troubleshooting.md).
