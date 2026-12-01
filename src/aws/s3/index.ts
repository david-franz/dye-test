import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import {
  type AdapterContext,
  type CheckpointOptions,
  type CheckpointRef,
  defineRef,
  type KeyValue,
  type LookupAdapter,
  type RefName,
  type SourceAdapter,
  type SourceRef,
  wholeSecond,
} from '../../core/adapters'
import { isArn } from '../../core/arn'
import { DyeConfigError, DyeGuardError } from '../../core/errors'
import { clientFor } from '../clients'
import { checkPutOptions, decodeBody, encodePayload, MARKER, sendOptions } from '../encode'
import { checkedArn, checkRefName, explainAwsError } from '../resources'

export function s3Client(ctx: AdapterContext): S3Client {
  return clientFor(ctx, 's3', (config) => new S3Client(config))
}

/** A conditional write lost: the object exists (412), or another write to it is in flight (409). */
function alreadyExists(error: unknown): boolean {
  const err = error as { name?: string; $metadata?: { httpStatusCode?: number } }
  return (
    err?.name === 'PreconditionFailed' ||
    err?.name === 'ConditionalRequestConflict' ||
    err?.$metadata?.httpStatusCode === 412
  )
}

export const s3Adapter: SourceAdapter & LookupAdapter = {
  service: 's3',
  scheme: 's3',

  /** Buckets by name. A bucket ARN (`arn:aws:s3:::name`) is accepted and reduced to the name. */
  async resolve(ctx, name) {
    let bucket = name
    if (isArn(name)) {
      const arn = checkedArn(ctx, name, 's3')
      if (arn.account || arn.region || arn.resource.includes('/')) {
        throw new DyeConfigError(`"${name}" isn't a bucket ARN. Give the bucket name.`)
      }
      bucket = arn.resource
    }
    return {
      service: 's3',
      name: bucket,
      target: bucket,
      arn: `arn:${ctx.partition}:s3:::${bucket}`,
      // Every S3 call sends ExpectedBucketOwner, so the bucket must be in this account.
      account: ctx.account,
      region: ctx.environment.region,
      fifo: false,
    }
  },

  async put(ctx, target, { payload, options, marker }) {
    checkPutOptions('S3', options, ['key', 'contentType', 'metadata'])
    const key = options.key
    if (typeof key !== 'string' || key === '') {
      throw new DyeConfigError(
        `S3 puts need a key: pass { key }, or give the bucket one with s3.bucket(name, { key }).`,
      )
    }
    const { bytes, contentType } = encodePayload(payload, 'S3')
    let out: { ETag?: string; VersionId?: string }
    try {
      out = await s3Client(ctx).send(
        new PutObjectCommand({
          Bucket: target.target,
          Key: key,
          Body: bytes,
          ContentType: options.contentType ?? contentType,
          Metadata: { ...options.metadata, ...(marker ? { [MARKER]: marker } : {}) },
          // Never replace an object dye-test didn't write (spec §7.3): cleanup would then delete it.
          IfNoneMatch: '*',
        }),
        sendOptions(ctx),
      )
    } catch (error) {
      if (alreadyExists(error)) {
        throw new DyeGuardError(
          `s3://${target.name}/${key} already exists, and dye-test doesn't overwrite data it didn't write.`,
          { hint: 'Put a dye in the key, e.g. incoming/<dye>.json.', cause: error },
        )
      }
      throw explainAwsError(error, {
        action: 's3:PutObject',
        resource: `s3://${target.name}/${key}`,
      })
    }
    return {
      meta: {
        bucket: target.name,
        key,
        ...(out.ETag ? { etag: out.ETag } : {}),
        ...(out.VersionId ? { versionId: out.VersionId } : {}),
      },
      // The exact version written, so cleanup removes it and leaves no delete marker (R6).
      cleanup: {
        service: 's3',
        command: 'DeleteObject',
        input: {
          Bucket: target.target,
          Key: key,
          ...(out.VersionId ? { VersionId: out.VersionId } : {}),
        },
      },
    }
  },

  async cleanup(ctx, descriptor) {
    const input = descriptor.input as { Bucket: string; Key: string; VersionId?: string }
    if (descriptor.command !== 'DeleteObject' || !input?.Bucket || !input.Key) {
      throw new DyeConfigError(`The S3 adapter can't run ${descriptor.command}.`)
    }
    try {
      await s3Client(ctx).send(
        new DeleteObjectCommand({
          Bucket: input.Bucket,
          Key: input.Key,
          ...(input.VersionId ? { VersionId: input.VersionId } : {}),
        }),
        sendOptions(ctx),
      )
    } catch (error) {
      throw explainAwsError(error, {
        action: input.VersionId ? 's3:DeleteObjectVersion' : 's3:DeleteObject',
        resource: `s3://${input.Bucket}/${input.Key}`,
      })
    }
  },

  /**
   * Polls for the object (spec §9.5): `HeadObject`, or `GetObject` when `match` needs the content.
   * A 404 means "not yet". A 403 fails straight away: without `s3:ListBucket`, S3 answers 403 for
   * missing objects too, so "not there yet" and "denied" can't be told apart.
   */
  async lookup(ctx, target, query) {
    if (typeof query.key !== 'string' || query.key === '') {
      throw new DyeConfigError('An S3 checkpoint needs a key: a string, or ({ dye }) => string.')
    }
    const key = query.key
    const location = `s3://${target.name}/${key}`
    const object = { Bucket: target.target, Key: key }
    let found: ObjectFound
    let body: unknown
    try {
      if (query.withBody) {
        const out = await s3Client(ctx).send(new GetObjectCommand(object), sendOptions(ctx))
        const decoded = decodeBody(
          (await out.Body?.transformToByteArray()) ?? new Uint8Array(),
          query.decode,
        )
        if ('problem' in decoded)
          return { found: false, state: `${location} exists, but ${decoded.problem}` }
        found = out
        body = decoded.body
      } else {
        found = await s3Client(ctx).send(new HeadObjectCommand(object), sendOptions(ctx))
      }
    } catch (error) {
      const err = error as { name?: string; $metadata?: { httpStatusCode?: number } }
      const status = err.$metadata?.httpStatusCode
      if (err.name === 'NotFound' || err.name === 'NoSuchKey' || status === 404) {
        return { found: false, state: `no object at ${location}` }
      }
      if (status === 403) {
        throw new DyeConfigError(`S3 answered 403 Forbidden for ${location}.`, {
          hint: 'Without s3:ListBucket, S3 answers 403 for missing objects, so dye-test can\'t tell "not there yet" from "denied". Give the role running the tests s3:GetObject and s3:ListBucket (spec §16.1).',
          cause: error,
        })
      }
      throw explainAwsError(error, {
        action: query.withBody ? 's3:GetObject' : 's3:GetObject (HeadObject)',
        resource: location,
      })
    }
    const {
      Body: _body,
      $metadata: _metadata,
      ...raw
    } = found as ObjectFound & {
      Body?: unknown
      $metadata?: unknown
    }
    return {
      found: true,
      observation: {
        body,
        attributes: { ...found.Metadata },
        meta: {
          bucket: target.name,
          key,
          ...(found.ETag ? { etag: found.ETag } : {}),
          ...(found.VersionId ? { versionId: found.VersionId } : {}),
          ...(found.ContentType ? { contentType: found.ContentType } : {}),
          ...(found.ContentLength !== undefined ? { size: found.ContentLength } : {}),
        },
        ...(found.LastModified
          ? { at: wholeSecond(found.LastModified.getTime(), 's3 LastModified') }
          : {}),
        raw,
      },
    }
  },
}

/** What HeadObject and GetObject both return about an object. */
interface ObjectFound {
  ETag?: string | undefined
  VersionId?: string | undefined
  ContentType?: string | undefined
  ContentLength?: number | undefined
  LastModified?: Date | undefined
  Metadata?: Record<string, string> | undefined
}

/** An S3 bucket as a checkpoint: polled for an object (spec §9.5). */
export interface S3CheckpointOptions extends CheckpointOptions {
  /** The object key, also the default key for puts: `({ dye }) => \`incoming/${dye}.json\``. */
  key: KeyValue<string>
}

/** An S3 bucket: a source, and with `key` also a checkpoint (spec §7.3, §7.4). */
function bucket(name: RefName): SourceRef
function bucket(name: RefName, options: S3CheckpointOptions): SourceRef & CheckpointRef
function bucket(name: RefName, options?: S3CheckpointOptions): SourceRef {
  checkRefName('s3.bucket', name)
  if (!options) return defineRef({ service: 's3', name, adapter: s3Adapter, source: s3Adapter })
  const { key, ...rest } = options
  if (typeof key !== 'string' && typeof key !== 'function') {
    throw new DyeConfigError('An s3.bucket checkpoint needs key: a string, or ({ dye }) => string.')
  }
  return defineRef({
    service: 's3',
    name,
    adapter: s3Adapter,
    source: s3Adapter,
    key,
    checkpoint: { kind: 'lookup' as const, adapter: s3Adapter, key, options: rest },
  })
}

export const s3 = { bucket }
