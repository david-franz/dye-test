import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import type { Logger } from '../core/log'
import type { SharedLedgerStore } from '../core/ports'
import type { Allowlist, InputRule } from './allowlist'
import { clientConfig, guardClient } from './clients'
import { explainAwsError } from './resources'

/**
 * The S3 ledger (spec §11.2): each run's ledger at `<prefix>/<runId>.json` in a bucket that is test
 * infrastructure, not part of the system under test. Its client is separate from the adapters', and
 * may only read, write, list and delete objects under the prefix in that bucket.
 */

/** What the ledger client may send: object calls on the ledger bucket, under its prefix. */
export function ledgerAllowlist(bucket: string, prefix: string): Allowlist {
  const keyed: InputRule = (input) => {
    if (input.Bucket !== bucket) return `${String(input.Bucket)} isn't the ledger bucket ${bucket}`
    return String(input.Key ?? '').startsWith(`${prefix}/`)
      ? undefined
      : `${String(input.Key)} isn't under the ledger prefix ${prefix}/`
  }
  return {
    PutObject: keyed,
    GetObject: keyed,
    DeleteObject: keyed,
    ListObjectsV2: (input) =>
      input.Bucket !== bucket
        ? `${String(input.Bucket)} isn't the ledger bucket ${bucket}`
        : String(input.Prefix ?? '').startsWith(`${prefix}/`)
          ? undefined
          : `ListObjectsV2 needs Prefix "${prefix}/"`,
  }
}

export function s3LedgerStore(options: {
  awsConfig: Readonly<Record<string, unknown>>
  account: string
  bucket: string
  prefix: string
  log?: Logger
}): SharedLedgerStore {
  const { bucket } = options
  const prefix = options.prefix.replace(/^\/+|\/+$/g, '')
  const client = new S3Client(clientConfig(options.awsConfig))
  guardClient(client, 's3', {
    account: options.account,
    allowlist: ledgerAllowlist(bucket, prefix),
    ...(options.log ? { log: options.log } : {}),
  })
  const key = (runId: string) => `${prefix}/${runId}.json`
  const location = `s3://${bucket}/${prefix}/`
  const explained = async <T>(action: string, what: string, call: () => Promise<T>) => {
    try {
      return await call()
    } catch (error) {
      throw explainAwsError(error, { action, resource: `the ledger ${what}` })
    }
  }

  return {
    location,
    async write(runId, body) {
      await explained('s3:PutObject', `${location}${runId}.json`, () =>
        client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key(runId),
            Body: body,
            ContentType: 'application/json',
          }),
        ),
      )
    },
    async remove(runId) {
      await explained('s3:DeleteObject', `${location}${runId}.json`, () =>
        client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key(runId) })),
      )
    },
    async list() {
      const out: { runId: string; body: string }[] = []
      let token: string | undefined
      do {
        const page = await explained('s3:ListObjectsV2', location, () =>
          client.send(
            new ListObjectsV2Command({
              Bucket: bucket,
              Prefix: `${prefix}/`,
              ...(token ? { ContinuationToken: token } : {}),
            }),
          ),
        )
        for (const object of page.Contents ?? []) {
          const name = object.Key?.slice(prefix.length + 1) ?? ''
          // Only this prefix's own ledgers, not anything in folders below it.
          if (!name.endsWith('.json') || name.includes('/')) continue
          const body = await explained('s3:GetObject', `s3://${bucket}/${object.Key}`, async () => {
            const got = await client.send(new GetObjectCommand({ Bucket: bucket, Key: object.Key }))
            return (await got.Body?.transformToString()) ?? ''
          })
          out.push({ runId: name.slice(0, -'.json'.length), body })
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined
      } while (token)
      return out
    },
  }
}
