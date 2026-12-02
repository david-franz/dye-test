import type { CheckpointRef, Decode, SourceRef } from '../core/adapters'
import { DyeConfigError } from '../core/errors'
import type { ParsedTarget } from '../core/uri'
import { dynamodb } from './dynamodb'
import { eventbridge } from './eventbridge'
import { kinesis } from './kinesis'
import { logs } from './logs'
import { s3 } from './s3'
import { sns } from './sns'
import { sqs } from './sqs'

/**
 * Refs for YAML targets (spec §8.2): `kinesis://orders-in` and the like, already interpolated, with
 * the step's fields. The same factories TypeScript tests use, so YAML behaves the same.
 */

export function sourceFor(target: ParsedTarget): SourceRef {
  switch (target.scheme) {
    case 'kinesis':
      return kinesis.stream(target.name)
    case 'sqs':
      return sqs.queue(target.name)
    case 'sns':
      return sns.topic(target.name)
    case 's3':
      return s3.bucket(target.name)
    case 'dynamodb':
      return dynamodb.table(target.name)
    case 'eventbridge':
      return eventbridge.bus(target.name)
    case 'logs':
      throw new DyeConfigError(`logs://${target.name} can't be a source: dye-test only reads logs.`)
  }
}

export interface CheckpointFields {
  correlate?: string
  filter?: 'none' | 'dye-prefix'
  decode?: Decode
  /** DynamoDB: the item's key. S3: the object key, when the target has none. */
  key?: unknown
  timestampFrom?: string
  /** SNS, SQS, EventBridge: the log groups to watch it through, instead of the ones found. */
  logs?: string | string[]
}

export function checkpointFor(target: ParsedTarget, fields: CheckpointFields): CheckpointRef {
  const decode = fields.decode !== undefined ? { decode: fields.decode } : {}
  switch (target.scheme) {
    case 'kinesis':
      return kinesis.stream(target.name, {
        correlate: required(fields.correlate, target),
        ...decode,
      })
    case 'sns':
      return sns.topic(target.name, {
        correlate: required(fields.correlate, target),
        ...(fields.filter !== undefined ? { filter: fields.filter } : {}),
        ...(fields.logs !== undefined ? { logs: fields.logs } : {}),
        ...decode,
      })
    case 's3': {
      const key = target.key ?? fields.key
      if (typeof key !== 'string' || key === '') {
        throw new DyeConfigError(`s3://${target.name} needs a key: s3://<bucket>/<key>, or key:.`)
      }
      return s3.bucket(target.name, { key, ...decode })
    }
    case 'dynamodb': {
      if (fields.key === null || typeof fields.key !== 'object' || Array.isArray(fields.key)) {
        throw new DyeConfigError(`dynamodb://${target.name} needs key, a map of the item's key.`)
      }
      return dynamodb.table(target.name, {
        key: fields.key as Record<string, unknown>,
        ...(fields.timestampFrom !== undefined ? { timestampFrom: fields.timestampFrom } : {}),
      })
    }
    // Never read directly (R3): seen through the logs of the Lambdas that read the queue.
    case 'sqs':
      return sqs.queue(target.name, {
        ...(fields.correlate !== undefined ? { correlate: fields.correlate } : {}),
        ...(fields.logs !== undefined ? { logs: fields.logs } : {}),
      })
    case 'eventbridge':
      return eventbridge.bus(target.name, {
        ...(fields.correlate !== undefined ? { correlate: fields.correlate } : {}),
        ...(fields.logs !== undefined ? { logs: fields.logs } : {}),
      })
    case 'logs':
      return logs.group(target.name, {
        ...(fields.correlate !== undefined ? { correlate: fields.correlate } : {}),
      })
  }
}

/** Whether a checkpoint target is read by a tap, which must open before the run acts (spec §7.5). */
export function isTapTarget(target: ParsedTarget): boolean {
  return target.scheme !== 's3' && target.scheme !== 'dynamodb'
}

function required(correlate: string | undefined, target: ParsedTarget): string {
  if (!correlate) {
    throw new DyeConfigError(
      `${target.scheme}://${target.name} needs correlate, the path to the dye, like $.body.orderId.`,
    )
  }
  return correlate
}
