import { createHash } from 'node:crypto'

export interface ShardRange {
  ShardId?: string | undefined
  HashKeyRange?: { StartingHashKey?: string | undefined; EndingHashKey?: string | undefined }
}

/** A partition key's hash key: MD5 of the key, read as an unsigned 128-bit integer (spec §9.4). */
export function hashKey(partitionKey: string): bigint {
  return BigInt(`0x${createHash('md5').update(partitionKey, 'utf8').digest('hex')}`)
}

/** True when the shard's hash key range holds `hash`. */
export function holds(shard: ShardRange, hash: bigint): boolean {
  const start = shard.HashKeyRange?.StartingHashKey
  const end = shard.HashKeyRange?.EndingHashKey
  if (start === undefined || end === undefined) return false
  return BigInt(start) <= hash && hash <= BigInt(end)
}

/** The shards whose ranges hold a partition key: one, or a parent and its child after resharding. */
export function shardsFor<S extends ShardRange>(shards: readonly S[], partitionKey: string): S[] {
  const hash = hashKey(partitionKey)
  return shards.filter((shard) => holds(shard, hash))
}
