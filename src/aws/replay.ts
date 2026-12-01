import type { AdapterContext, CleanupDescriptor, SourceAdapter } from '../core/adapters'
import { DyeConfigError } from '../core/errors'
import { dynamodbAdapter } from './dynamodb'
import { s3Adapter } from './s3'

/** The adapters whose puts leave something to clean up (spec §7.3). */
const CLEANERS: Readonly<Record<string, SourceAdapter>> = {
  s3: s3Adapter,
  dynamodb: dynamodbAdapter,
}

/**
 * Replays a ledger `aws` entry through the adapter that wrote it, so a dead run's S3 objects and
 * DynamoDB items can still be deleted (spec §11.2). `dye sweep` passes this to `replayLedger` (M3).
 * The descriptor goes through the same allowlisted clients as a live run's cleanup.
 */
export function awsReplayer(ctx: AdapterContext): (descriptor: CleanupDescriptor) => Promise<void> {
  return async (descriptor) => {
    const adapter = Object.hasOwn(CLEANERS, descriptor.service)
      ? CLEANERS[descriptor.service]
      : undefined
    if (!adapter?.cleanup) {
      throw new DyeConfigError(
        `dye-test can't replay ${descriptor.service} ${descriptor.command}: no adapter cleans up ${descriptor.service}.`,
      )
    }
    await adapter.cleanup(ctx, descriptor)
  }
}
