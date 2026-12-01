import {
  type CheckpointOptions,
  type CheckpointRef,
  defineRef,
  type KeyValue,
  type LookupAdapter,
  type RefName,
  type SourceAdapter,
  type SourceRef,
} from '../../core/adapters'
import { isArn } from '../../core/arn'
import { DyeConfigError } from '../../core/errors'
import { checkedArn, checkRefName } from '../resources'

export const dynamodbAdapter: SourceAdapter & LookupAdapter = {
  service: 'dynamodb',
  scheme: 'dynamodb',

  /** Tables by name or ARN; both go to the API as `TableName` (spec §4.4). */
  async resolve(ctx, name) {
    if (isArn(name)) {
      const arn = checkedArn(ctx, name, 'dynamodb')
      return {
        service: 'dynamodb',
        name: arn.resource.replace(/^table\//, ''),
        target: name,
        arn: name,
        account: arn.account,
        region: arn.region,
        fifo: false,
      }
    }
    return {
      service: 'dynamodb',
      name,
      target: name,
      arn: `arn:${ctx.partition}:dynamodb:${ctx.environment.region}:${ctx.account}:table/${name}`,
      account: ctx.account,
      region: ctx.environment.region,
      fifo: false,
    }
  },

  async put() {
    throw new DyeConfigError('DynamoDB puts arrive in M2 step 2.')
  },

  async lookup() {
    throw new DyeConfigError('DynamoDB lookups arrive in M2 step 4.')
  },
}

/** A DynamoDB table as a checkpoint: polled for an item (spec §9.5). */
export interface DynamoDbCheckpointOptions extends Omit<CheckpointOptions, 'decode'> {
  /** The item's key: `({ dye }) => ({ orderId: dye })`. */
  key: KeyValue<Record<string, unknown>>
  /** Path to an item attribute holding when the item was written, for the trace. */
  timestampFrom?: string
}

/** A DynamoDB table: a source, and with `key` also a checkpoint (spec §7.3, §7.4). */
function table(name: RefName): SourceRef
function table(name: RefName, options: DynamoDbCheckpointOptions): SourceRef & CheckpointRef
function table(name: RefName, options?: DynamoDbCheckpointOptions): SourceRef {
  checkRefName('dynamodb.table', name)
  if (!options) {
    return defineRef({
      service: 'dynamodb',
      name,
      adapter: dynamodbAdapter,
      source: dynamodbAdapter,
    })
  }
  const { key, ...rest } = options
  if (typeof key !== 'function' && (typeof key !== 'object' || key === null)) {
    throw new DyeConfigError(
      'A dynamodb.table checkpoint needs key: an object, or ({ dye }) => ({ id: dye }).',
    )
  }
  return defineRef({
    service: 'dynamodb',
    name,
    adapter: dynamodbAdapter,
    source: dynamodbAdapter,
    checkpoint: { kind: 'lookup' as const, adapter: dynamodbAdapter, key, options: rest },
  })
}

export const dynamodb = { table }
