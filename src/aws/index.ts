// `import { kinesis, sqs, sns, s3, dynamodb, eventbridge, logs } from 'dye-test/aws'`: sources and checkpoints for
// flows and runs (spec §7.3, §7.4). Each factory returns an object that carries its adapter, so
// importing this entry is what loads the AWS service clients.

export type { DynamoDbCheckpointOptions } from './dynamodb'
export { dynamodb } from './dynamodb'
export type { EventBridgeCheckpointOptions } from './eventbridge'
export { eventbridge } from './eventbridge'
export type { KinesisCheckpointOptions } from './kinesis'
export { kinesis } from './kinesis'
export type { LogsCheckpointOptions } from './logs'
export { logs } from './logs'
export type { S3CheckpointOptions } from './s3'
export { s3 } from './s3'
export type { SnsCheckpointOptions } from './sns'
export { sns } from './sns'
export type { SqsCheckpointOptions } from './sqs'
export { sqs } from './sqs'
