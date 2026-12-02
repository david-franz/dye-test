# 1. Concepts

dye-test works like a plumber's dye test: put coloured dye in one end of the pipes, and see where it comes out. Here the pipes are your AWS pipeline, and the dye is a unique value carried by test data.

A typical pipeline is a chain of asynchronous hops:

```text
orders-in (Kinesis) → ingest Lambda → orders (DynamoDB) + order-events (SNS)
  → reservations (SQS) → reserve Lambda → Inventory API → inventory-events (SNS) → …
```

A dye-test test puts an order into `orders-in`, then checks that it reached each point it should, how long each hop took, and what the end result was.

## The words dye-test uses

| Word | Meaning |
| --- | --- |
| **Run** | One execution of one test. It has a unique run id, such as `dfranz-01jy3k8q9x4m2b7c5d6e8f9g0h`, shown short as `9g0h`. |
| **Dye** | A unique value made for each run, such as `dye-01jy3k8q…`. You put it in a field your pipeline already carries, usually a business id like `orderId`. dye-test matches everything on it, so a run only ever sees its own data. |
| **Source** | Somewhere a test puts data in: a Kinesis stream, SQS queue, SNS topic, EventBridge bus, S3 bucket or DynamoDB table. Or your own API, over HTTP. |
| **Checkpoint** | Somewhere a test checks the dye arrived (`reach`), or didn't (`never`). |
| **Tap** | How dye-test watches a stream of messages for the dye: by reading a Kinesis stream or log group, or with a temporary queue of its own on an SNS topic. |
| **Lookup** | A checkpoint checked by asking for one thing by its key: a DynamoDB item, an S3 object, or an API response. |
| **Flow** | A named set of sources and checkpoints that describes one pipeline, so tests can say `put('ordersIn')` and `reach('stored')`. Optional. |
| **Fixture** | Something a run creates for itself through your own API before it starts, such as a SKU with stock 5, and deletes afterwards. |
| **Scenario** | A test written in YAML. |
| **Trace** | The record of a run: each step, when the dye reached each point, and how long each hop took. |

## Why a dye

Shared test environments are busy. Other people's tests and real traffic go through the same topics and queues. If your test waited for "a message on `order-events`", it could see anybody's. By putting a value nobody else has into the data, dye-test can pick out exactly your messages, however many others go past, and two people can run the same test at the same time without interfering.

The dye only works if it survives the pipeline. That's why it goes into a business field such as `orderId`, which every service copies forward, rather than into a header or an attribute that the first Lambda might drop.

When a later service only carries a different id, such as a `reservationId`, a test can take that id from an earlier step and wait for it instead (`equals:` in YAML, `equals` in TypeScript).

<details>
<summary><strong>How this works in AWS: delivery is asynchronous and at-least-once</strong></summary>

Most AWS messaging services hand a message on and return before anyone has processed it. SNS, SQS, EventBridge and Kinesis are all asynchronous: a `Publish` or `PutRecord` succeeds as soon as AWS has stored the message, and delivery to consumers happens afterwards, in its own time.

They're also at-least-once: a message can be delivered more than once (after a timeout, a retry or a redrive). So a correct pipeline has to cope with duplicates, and so does a test. dye-test counts a repeat delivery of the same message as a *duplicate*, not as a second message. A message's identity comes from AWS: the SNS `MessageId`, a Kinesis record's shard and sequence number, or a log event's id.

There's no ordering across hops either. A message can reach DynamoDB after it reaches the next SNS topic, depending on what each Lambda does first. dye-test doesn't assume any order between checkpoints.

</details>

## What a test does

Every test, YAML or TypeScript, follows the same shape:

1. **Set up.** dye-test checks which AWS account it's about to use (the *account guard*), makes the run's dyes, and opens the taps it will need, so they're watching before anything happens.
2. **Fixtures.** The run creates what it needs through your API, such as a SKU.
3. **Steps.** It puts data in, and waits for the dye at each checkpoint, or checks an API until it shows the right state (`eventually`).
4. **Cleanup.** Whatever happened, it deletes what it created, newest first.
5. **Result.** It prints the trace, and fails with a message that says where the dye got stuck.

## Three principles

- **Zero changes to your services.** dye-test deploys nothing into your stack and changes no code or configuration. It uses what your environment already exposes.
- **Safe in shared environments.** It refuses to touch an AWS account you haven't listed, creates nothing unless you allow it (`createTaps`), never reads your application's queues, and only deletes what it wrote itself.
- **Says where it broke.** A failure names the last checkpoint reached and the first one missed, and shows what it saw instead.

Next: [Getting started](02-getting-started.md).
