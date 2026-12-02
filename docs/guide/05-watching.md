# 5. Watching your pipeline

A checkpoint is somewhere dye-test checks the dye passed. How it checks depends on the resource, and on whether the environment lets dye-test create anything (`createTaps`). This chapter goes through each kind, what it costs, and what it can and can't tell you.

| Checkpoint | How it's watched | Creates anything? | Time it records |
| --- | --- | --- | --- |
| Kinesis stream | reads the stream | no | AWS's arrival time, 1 ms |
| DynamoDB table | looks the item up by key | no | when it was found, ± the poll interval |
| S3 bucket | looks the object up by key | no | the object's `LastModified`, ± 500 ms |
| Your API | `eventually`, until it answers as expected | no | when it answered, ± the interval |
| CloudWatch log group | reads the log group | no | when the service logged the line |
| SNS topic, `createTaps` on | a temporary queue subscribed to the topic | a `dyetest-*` queue and a subscription | SNS's publish time, 1 ms |
| SNS topic, `createTaps` off | through its subscribers' logs | no | when the consumer logged it, approximate |
| SQS queue | through the logs of the Lambdas that read it | no | when the consumer logged it, approximate |
| EventBridge bus | through the logs of its rules' targets | no | when the consumer logged it, approximate |

## Kinesis streams

dye-test reads the stream directly, from 5 seconds before the run started, so it sees records whenever it starts reading. It reads each shard at most once every 2 seconds (`taps.kinesisPollInterval`). With `partitionKey`, it reads only the shard that key goes to.

<details>
<summary><strong>How this works in AWS: shards and read limits</strong></summary>

A Kinesis stream is split into *shards*. Each record goes to one shard, chosen by an MD5 hash of its partition key, and each shard keeps its records in order for the stream's retention period (24 hours by default). Reading is done with *iterators*: dye-test asks for an iterator `AT_TIMESTAMP` (5 s before the run), then calls `GetRecords` with it, and follows the next iterator it gets back.

Reading doesn't remove anything, so many consumers can read the same stream. But every standard consumer of a shard shares one limit: 5 `GetRecords` calls per second per shard. Your application's Lambda already uses some of that: its event source mapping polls each shard too, roughly once a second. dye-test's one call every 2 seconds per shard is a fraction of it, and it backs off if AWS throttles it, counting throttles in the trace, since they can slow your application too.

When a stream is resharded, a shard closes and its children take over. dye-test follows them.

Kinesis records can't be deleted, so dye-test never cleans up what it puts on a stream. The dye makes each run's records its own.

</details>

## DynamoDB items and S3 objects

These are *lookups*: dye-test asks for one item or object by its key, every 250 ms at first, slowing to every 2 s (or at a fixed `interval`). An item or object that exists but doesn't fit `match` counts as "not yet", and the last one seen is shown if the step times out.

For S3, grant `s3:ListBucket`. Without it, S3 answers 403 for an object that doesn't exist yet, and dye-test can't tell "not there yet" from "not allowed", so it fails straight away and says to grant it.

<details>
<summary><strong>How this works in AWS: consistency and timestamps</strong></summary>

DynamoDB lookups use strongly consistent reads, so an item that was written is found on the next poll. S3 reads are strongly consistent too. dye-test never configures S3 event notifications to learn about new objects: a bucket has one notification configuration, owned by your infrastructure code, and changing it would replace your own.

S3's `LastModified` is in whole seconds, so dye-test records it as the middle of that second, ± 500 ms. DynamoDB has no write time; set `timestampFrom` to an attribute that holds one, or dye-test uses the time it found the item.

</details>

## Your APIs

The final check is usually your own API: `eventually` (YAML) or `run.eventually` (TypeScript) retries until it answers as expected. Assert the full state you expect ("stock is 3"), not a precondition ("the SKU exists"), so the retry waits for the right thing.

## CloudWatch log groups

A log group is read like a stream: from 5 seconds before the run, checking every 2 s (`taps.logsPollInterval`), and creating nothing. dye-test finds the dye anywhere in a line by default (`correlate: contains`), which suits text and JSON lines alike. For structured JSON lines, a path works too: `correlate: $.body.orderId`. A line's `body` is its JSON, or its text, without Lambda's own prefix.

```yaml
- reach: logs:///aws/lambda/reserve-stock-${vars.stage}
  within: 30s
```

This is useful on its own ("the fulfil Lambda logged this order"), and it's how dye-test watches topics, queues and buses when it can't watch them directly (below).

<details>
<summary><strong>How this works in AWS: log ingestion and filter patterns</strong></summary>

Services send log lines to CloudWatch Logs, which stores them in *log streams* inside a *log group*. A Lambda function logs to `/aws/lambda/<function name>` unless its `LoggingConfig` names another group. Each line has a timestamp set by the service when it logged it, and an ingestion time when CloudWatch received it; a line usually arrives within a few seconds, but can arrive later.

dye-test reads with `FilterLogEvents`. It asks for only the lines that contain the dyes runs are waiting for, using a *filter pattern* of quoted terms (`"dye-01jy…"`), and reads each group again every 2 seconds, overlapping each read with the last by 60 seconds to catch late lines. When a run starts waiting for a new value, it also looks back over the run so far once.

`FilterLogEvents` is limited per account and region (5 to 25 calls a second, depending on the region), shared by everyone using it. One reader per log group per machine keeps dye-test well within that. The filter pattern is only an optimisation: dye-test checks every line it receives itself.

Lambda can log in two formats. In the text format, each line starts with a timestamp, the request id and the level, separated by tabs, then your message; dye-test drops that prefix. In the JSON format, each line is a JSON object. Either way, a line that is JSON becomes an object you can match on.

</details>

## SNS topics

An SNS topic can't be read: messages only go to its subscribers. So dye-test has two ways to watch one.

### With `createTaps`: a queue of dye-test's own

Where the environment sets `createTaps: true` (LocalStack, or a sandbox account), dye-test creates an SQS queue named `dyetest-<you>-<machine>-<hash>-0`, subscribes it to the topic, and reads every message from it, keeping those with your dye.

- A new subscription takes a moment to start delivering, so the first run waits for a warm-up (10 s on AWS, 1 s on LocalStack). The queue is kept for reuse, so later runs on the same machine start at once.
- The queue keeps messages for 5 minutes, is encrypted, and only that topic can send to it.
- Queues idle for 2 hours are removed by the automatic sweep. `dye sweep` removes them by hand.
- `filter: dye-prefix` adds a subscription filter so only test messages are delivered, for busy topics.

This sees exactly what was published, with SNS's own publish time, and works whether or not anyone logs anything.

<details>
<summary><strong>How this works in AWS: SNS fan-out and subscriptions</strong></summary>

SNS is publish/subscribe: a topic keeps no messages. When something publishes, SNS delivers a copy to every subscription: SQS queues, Lambda functions, HTTPS endpoints, email. Each subscriber gets its own copy, so adding dye-test's queue doesn't change what your own subscribers receive.

Subscribing a queue in the same account needs only IAM permission, plus a queue policy that lets the topic send to it (dye-test writes that policy when it creates the queue). A topic in another account needs its topic policy to allow the subscription, and the subscription must be confirmed, which dye-test does from the confirmation message.

A new subscription doesn't deliver straight away, and there's no safe way to test when it starts: publishing a test message would reach your application's subscribers too. So dye-test waits a fixed warm-up after creating one.

Subscription filter policies are evaluated by SNS before delivery. Changes to them can take minutes to apply, which is why dye-test only ever filters on the fixed `dye-` prefix, never on a particular run's dye.

</details>

### Without `createTaps`: through the subscribers' logs

Where `createTaps` is off, the default for real AWS, dye-test creates nothing. Instead it finds who consumes the topic, and reads their logs:

1. It lists the topic's subscriptions (`ListSubscriptionsByTopic`).
2. For a Lambda subscriber, it reads that function's log group.
3. For an SQS subscriber, it finds the Lambdas that read the queue (their event source mappings), and reads their log groups.
4. It reads each line back to the message that was published: if a consumer logs its whole incoming event, dye-test unwraps the SQS record and the SNS envelope to get the message itself. Then `correlate` and `match` work on the message, just as with a direct tap.

The trace says so:

```text
  reserved  sns inventory-events-dev (via logs)   ~+2.4s
            via logs /aws/lambda/reserve (reserve reads reservations, subscribed to inventory-events-dev)
```

What this can't do:

- **It shows a consumer received the message**, one step after the topic. If the consumer fails before logging, the failure looks like it happened at the topic.
- **The time is when the consumer logged it**, shown as approximate (`~`).
- **`match` needs the whole event logged.** If a consumer logs only some fields, dye-test can still find the dye in the line, but can't check `match`; it reports that as a near miss.
- **`never` is inconclusive.** A line that wasn't logged proves nothing, so `never` fails as inconclusive, unless the dye does show up, in which case it fails as a real failure.
- **Some consumers can't be seen**: HTTPS subscribers, a queue that no Lambda reads (an ECS service polling it, say), or a function in another account. dye-test lists them. Name the right log groups yourself with `logs:`:

  ```yaml
  - reach: sns://inventory-events-${vars.stage}
    correlate: $.body.orderId
    logs: /ecs/fulfilment-${vars.stage}
  ```

`dye doctor` shows where each checkpoint will be watched from before you run anything.

## SQS queues

dye-test never reads your application's queues. Reading one would take messages away from the service that consumes it. So an SQS checkpoint is always watched through the logs of the Lambdas that read the queue, as above:

```yaml
- reach: sqs://reservations-${vars.stage}
```

<details>
<summary><strong>How this works in AWS: why reading a queue would break your service</strong></summary>

An SQS queue delivers each message to one consumer at a time. When a consumer receives a message, it becomes invisible to everyone else for the queue's *visibility timeout*, and it's gone for good once the consumer deletes it. If a test received messages from your application's queue, your service wouldn't get them: at best they'd come back after the timeout, late; at worst the test would delete them.

There's also no way to look at a message without receiving it. So the safe options are watching the queue's consumers (their logs, or their effects in DynamoDB, S3 or your API) or the topic upstream of the queue. Hard rule R3 is that dye-test never receives from, purges or changes a queue it didn't create.

</details>

## EventBridge buses

An EventBridge bus can be a source (`PutEvents`) and a checkpoint. As a checkpoint, dye-test lists the bus's rules and their targets, and reads the logs of the Lambdas they invoke, or a log group a rule sends events to. It unwraps each line back to the event, and its `detail` becomes the body:

```yaml
- reach: eventbridge://orders-${vars.stage}
  correlate: $.body.orderId
```

Watching a bus directly, with a temporary rule of dye-test's own, is planned for an alpha after the first.

<details>
<summary><strong>How this works in AWS: rules and targets</strong></summary>

An event bus receives events with `PutEvents` and keeps none of them. Each *rule* on the bus has an event pattern; for every event that matches, EventBridge sends it to the rule's *targets* (up to five per rule): Lambda functions, SQS queues, log groups, Step Functions and more. A common setup for debugging is a rule that sends every event to a log group, which dye-test can read directly.

`PutEvents` answers successfully even when an entry was rejected, reporting failures per entry. dye-test checks each entry and fails the put if it was rejected. An event's `source` and `detail-type` are what rules usually match on, so a put needs both.

</details>

## Choosing

- **Prefer what creates nothing**: Kinesis reads, lookups, your API, and logs.
- **Assert on the end state with your API**; use checkpoints along the way to see where things go wrong, and how long each hop takes.
- **Turn on `createTaps`** where it's acceptable (LocalStack, a sandbox) when you need exact SNS timings, `never` on a topic, or to watch a topic whose consumers don't log.

Next: [Permissions and safety](06-permissions.md).
