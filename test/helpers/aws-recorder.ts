import { type CommandEvent, commandObservers } from '../../src/aws/clients'

/**
 * Records every command dye-test's own clients send, and checks them against the hard rules
 * (spec §1.4, §18). The forbidden list here is written separately from the allowlists in
 * src/aws/allowlist.ts, so an allowlist that is too permissive still gets caught.
 */
export function recordAwsCommands() {
  const events: CommandEvent[] = []
  const observer = (event: CommandEvent) => {
    events.push(event)
  }
  commandObservers.add(observer)
  return {
    events,
    /** Commands as `service:Command`, in order. */
    names: () => events.map((e) => `${e.service}:${e.command}`),
    /** Every recorded command that breaks a hard rule, with the rule. */
    violations: () =>
      events.flatMap((e) => {
        const reason = forbiddenReason(e)
        return reason ? [`${e.service}:${e.command} ${JSON.stringify(e.input)}: ${reason}`] : []
      }),
    stop: () => {
      commandObservers.delete(observer)
    },
  }
}

const SQS_QUEUE_COMMANDS = [
  'ReceiveMessage',
  'DeleteMessage',
  'DeleteMessageBatch',
  'ChangeMessageVisibility',
  'ChangeMessageVisibilityBatch',
  'PurgeQueue',
  'SetQueueAttributes',
  'AddPermission',
  'RemovePermission',
  'TagQueue',
  'UntagQueue',
  'DeleteQueue',
]

const FORBIDDEN: Record<string, RegExp> = {
  // Changing stream settings or consumers (R4), or creating and deleting streams (R5).
  kinesis:
    /^(CreateStream|DeleteStream|UpdateShardCount|UpdateStreamMode|MergeShards|SplitShard|.*StreamRetentionPeriod|.*StreamEncryption|RegisterStreamConsumer|DeregisterStreamConsumer|AddTagsToStream|RemoveTagsFromStream|PutResourcePolicy|DeleteResourcePolicy|EnableEnhancedMonitoring|DisableEnhancedMonitoring)$/,
  // Topic configuration (R4), creating and deleting topics (R5).
  sns: /^(CreateTopic|DeleteTopic|SetTopicAttributes|AddPermission|RemovePermission|PutDataProtectionPolicy|TagResource|UntagResource)$/,
  // Bus configuration (R4), creating and deleting buses (R5). Rules are checked by name below.
  eventbridge:
    /^(CreateEventBus|DeleteEventBus|UpdateEventBus|PutPermission|RemovePermission|TagResource|UntagResource|EnableRule|DisableRule|CreateArchive|DeleteArchive|UpdateArchive|StartReplay|CreateEndpoint|DeleteEndpoint|UpdateEndpoint)$/,
  // Writing logs, or changing log groups and their subscriptions (R4, R5): dye-test only reads.
  logs: /^(CreateLogGroup|DeleteLogGroup|CreateLogStream|DeleteLogStream|PutLogEvents|PutRetentionPolicy|DeleteRetentionPolicy|PutSubscriptionFilter|DeleteSubscriptionFilter|PutMetricFilter|DeleteMetricFilter|AssociateKmsKey|DisassociateKmsKey|PutDataProtectionPolicy|DeleteDataProtectionPolicy|PutResourcePolicy|DeleteResourcePolicy|TagResource|UntagResource|TagLogGroup|UntagLogGroup)$/,
  // Bucket configuration (R4), creating and deleting buckets (R5), bulk or broad deletes (R6).
  s3: /^(CreateBucket|DeleteBucket.*|PutBucket.*|DeleteObjects|RestoreObject|PutObjectAcl|PutObjectRetention|PutObjectLegalHold|PutObjectTagging)$/,
  // Table settings (R4), creating and deleting tables (R5), changing data dye-test didn't write (R6).
  dynamodb:
    /^(CreateTable|DeleteTable|UpdateTable|UpdateTimeToLive|UpdateContinuousBackups|TagResource|UntagResource|PutResourcePolicy|UpdateItem|BatchWriteItem|TransactWriteItems|ExecuteStatement|BatchExecuteStatement|ExecuteTransaction)$/,
}

/** Why a command breaks a hard rule, or undefined if it doesn't. */
export function forbiddenReason(event: CommandEvent): string | undefined {
  const { service, command, input } = event
  if (service === 'sts') {
    return command === 'GetCallerIdentity' ? undefined : 'R1: STS is only for the account check'
  }
  if (service === 'sqs') {
    const url = typeof input.QueueUrl === 'string' ? input.QueueUrl : ''
    const own = (url.split('/').at(-1) ?? '').startsWith('dyetest-')
    if (SQS_QUEUE_COMMANDS.includes(command) && !own) {
      return "R3: reads or changes a queue dye-test didn't create"
    }
    if (command === 'CreateQueue' && !String(input.QueueName ?? '').startsWith('dyetest-')) {
      return 'R5: creates a queue not named dyetest-*'
    }
    return undefined
  }
  if (service === 'sns' && command === 'Subscribe') {
    const endpoint = String(input.Endpoint ?? '')
    return (endpoint.split(':').at(-1) ?? '').startsWith('dyetest-')
      ? undefined
      : 'R4: subscribes something other than a dye-test queue'
  }
  if (service === 'lambda' && !/^(List|Get)/.test(command)) {
    return 'R4: changes or invokes a function; dye-test only reads where one logs'
  }
  if (
    service === 'eventbridge' &&
    /^(PutRule|DeleteRule|PutTargets|RemoveTargets)$/.test(command)
  ) {
    const rule = String(input.Name ?? input.Rule ?? '')
    return rule.startsWith('dyetest-') ? undefined : "R4: changes a rule dye-test didn't create"
  }
  const pattern = FORBIDDEN[service]
  return pattern?.test(command)
    ? 'R4–R6: changes configuration or data dye-test may not touch'
    : undefined
}
