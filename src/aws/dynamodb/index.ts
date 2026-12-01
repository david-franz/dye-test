import {
  type AttributeValue,
  DeleteItemCommand,
  DescribeTableCommand,
  DynamoDBClient,
} from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import {
  type AdapterContext,
  type CheckpointOptions,
  type CheckpointRef,
  defineRef,
  type KeyValue,
  type LookupAdapter,
  type RefName,
  type Resolved,
  type SourceAdapter,
  type SourceRef,
} from '../../core/adapters'
import { isArn } from '../../core/arn'
import { DyeConfigError, DyeGuardError } from '../../core/errors'
import { clientFor } from '../clients'
import { checkPutOptions, sendOptions } from '../encode'
import { checkedArn, checkRefName, explainAwsError } from '../resources'

const documentClients = new WeakMap<DynamoDBClient, DynamoDBDocumentClient>()
const keySchemas = new WeakMap<DynamoDBClient, Map<string, Promise<string[]>>>()

function baseClient(ctx: AdapterContext): DynamoDBClient {
  return clientFor(ctx, 'dynamodb', (config) => new DynamoDBClient(config))
}

/**
 * The session's document client. It shares the base client's middleware stack, so the allowlist
 * applies, and sees PutItem and GetItem rather than PutCommand and GetCommand.
 */
export function documentClient(ctx: AdapterContext): DynamoDBDocumentClient {
  const base = baseClient(ctx)
  let client = documentClients.get(base)
  if (!client) {
    client = DynamoDBDocumentClient.from(base, {
      marshallOptions: { removeUndefinedValues: true },
    })
    documentClients.set(base, client)
  }
  return client
}

/** The table's key attribute names, partition key first, from DescribeTable once per session. */
async function keySchema(ctx: AdapterContext, target: Resolved): Promise<string[]> {
  const base = baseClient(ctx)
  let tables = keySchemas.get(base)
  if (!tables) {
    tables = new Map()
    keySchemas.set(base, tables)
  }
  let names = tables.get(target.target)
  if (!names) {
    names = base
      .send(new DescribeTableCommand({ TableName: target.target }), sendOptions(ctx))
      .then(({ Table }) => {
        const schema = Table?.KeySchema ?? []
        const hash = schema.find((k) => k.KeyType === 'HASH')?.AttributeName
        const range = schema.find((k) => k.KeyType === 'RANGE')?.AttributeName
        if (!hash)
          throw new DyeConfigError(`DescribeTable returned no key schema for ${target.name}.`)
        return range ? [hash, range] : [hash]
      })
      .catch((error: unknown) => {
        tables?.delete(target.target)
        throw explainAwsError(error, {
          action: 'dynamodb:DescribeTable',
          resource: `Table ${target.name}`,
        })
      })
    tables.set(target.target, names)
  }
  return names
}

/** A key attribute as stored in a cleanup descriptor: AttributeValue form, binary as base64. */
type StoredValue = { S: string } | { N: string } | { B: string }

/** The item's key, in a form that survives JSON so sweep can replay the delete (spec §11.2). */
function descriptorKey(
  item: Record<string, unknown>,
  names: readonly string[],
  table: string,
): Record<string, StoredValue> {
  const key: Record<string, StoredValue> = {}
  for (const name of names) {
    const value = item[name]
    if (typeof value === 'string') key[name] = { S: value }
    else if (typeof value === 'number' || typeof value === 'bigint')
      key[name] = { N: String(value) }
    else if (value instanceof Uint8Array) key[name] = { B: Buffer.from(value).toString('base64') }
    else {
      throw new DyeConfigError(
        `The item has no usable ${name}, which is part of table ${table}'s key (${names.join(', ')}).`,
      )
    }
  }
  return key
}

function attributeValues(key: Record<string, StoredValue>): Record<string, AttributeValue> {
  return Object.fromEntries(
    Object.entries(key).map(([name, value]) => [
      name,
      'B' in value ? { B: Buffer.from(value.B, 'base64') } : value,
    ]),
  )
}

/** The key as plain values, for the trace and messages. */
function plainKey(key: Record<string, StoredValue>): Record<string, string | number> {
  return Object.fromEntries(
    Object.entries(key).map(([name, value]) => [
      name,
      'S' in value ? value.S : 'N' in value ? Number(value.N) : `base64:${value.B}`,
    ]),
  )
}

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

  async put(ctx, target, { payload, options }) {
    checkPutOptions('DynamoDB', options, [])
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      throw new DyeConfigError('DynamoDB puts take an item: an object of attributes.')
    }
    const item = payload as Record<string, unknown>
    const keyNames = await keySchema(ctx, target)
    const key = descriptorKey(item, keyNames, target.name)
    try {
      await documentClient(ctx).send(
        new PutCommand({
          TableName: target.target,
          Item: item,
          // Never replace an item dye-test didn't write (spec §7.3): cleanup would then delete it.
          ConditionExpression: 'attribute_not_exists(#pk)',
          ExpressionAttributeNames: { '#pk': keyNames[0] ?? '' },
        }),
        sendOptions(ctx),
      )
    } catch (error) {
      if ((error as { name?: string }).name === 'ConditionalCheckFailedException') {
        throw new DyeGuardError(
          `Table ${target.name} already has an item with key ${JSON.stringify(plainKey(key))}, and dye-test doesn't overwrite data it didn't write.`,
          { hint: 'Put a dye in the key, e.g. { orderId: run.dye }.', cause: error },
        )
      }
      throw explainAwsError(error, {
        action: 'dynamodb:PutItem',
        resource: `Table ${target.name}`,
      })
    }
    return {
      meta: { table: target.name, key: plainKey(key) },
      cleanup: {
        service: 'dynamodb',
        command: 'DeleteItem',
        input: { TableName: target.target, Key: key },
      },
    }
  },

  async cleanup(ctx, descriptor) {
    const input = descriptor.input as { TableName: string; Key: Record<string, StoredValue> }
    if (descriptor.command !== 'DeleteItem' || !input?.TableName || !input.Key) {
      throw new DyeConfigError(`The DynamoDB adapter can't run ${descriptor.command}.`)
    }
    try {
      await baseClient(ctx).send(
        new DeleteItemCommand({ TableName: input.TableName, Key: attributeValues(input.Key) }),
        sendOptions(ctx),
      )
    } catch (error) {
      throw explainAwsError(error, {
        action: 'dynamodb:DeleteItem',
        resource: `Table ${input.TableName}`,
      })
    }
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
