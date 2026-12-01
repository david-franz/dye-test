// M2 step 1 against LocalStack: dye-test's AWS clients, their allowlist, and resolution.

import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { PurgeQueueCommand, SQSClient } from '@aws-sdk/client-sqs'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { clientFor, guardClient } from '../../src/aws/clients'
import { sqsAdapter } from '../../src/aws/sqs'
import type { AdapterContext } from '../../src/core/adapters'
import { assertArnAllowed } from '../../src/core/arn'
import { clearConfigCache } from '../../src/core/config/load'
import { DyeConfigError, DyeGuardError } from '../../src/core/errors'
import { createLogger } from '../../src/core/log'
import { systemClock } from '../../src/core/time/clock'
import { dye } from '../../src/index'
import {
  endpoint,
  LOCALSTACK_ACCOUNT,
  localstackResources,
  type Queue,
  REGION,
  receivePlain,
  sendPlain,
} from '../helpers/localstack'
import { configSource, makeTempDir, type TempDir } from '../helpers/temp'

const res = localstackResources('plumbing')
let queue: Queue
let bucket: string
let dir: TempDir

beforeAll(async () => {
  queue = await res.queue('orders')
  bucket = await res.bucket('uploads')
  dir = await makeTempDir()
  clearConfigCache()
  const config = {
    environments: { local: { region: REGION, localstack: { endpoint } } },
    defaultEnvironment: 'local',
    allowedAccounts: [],
  }
  vi.stubEnv('DYE_CONFIG', await dir.write('dye.config.ts', configSource(config)))
  vi.stubEnv('DYE_ENV', '')
})

afterAll(async () => {
  vi.unstubAllEnvs()
  await dir.remove()
  await res.destroy()
})

/** The adapter context a run builds, from a real LocalStack session. */
async function sessionContext(): Promise<AdapterContext> {
  const { value } = await dye.run((run) => ({
    environment: run.environment,
    vars: run.vars,
    awsConfig: run.aws.config,
  }))
  return {
    ...value,
    account: LOCALSTACK_ACCOUNT,
    partition: 'aws',
    guard: { assertArn: (arn) => assertArnAllowed(arn, [LOCALSTACK_ACCOUNT]) },
    log: createLogger('silent'),
    clock: systemClock,
  }
}

describe("dye-test's AWS clients", () => {
  it('never let a blocked command reach LocalStack', async () => {
    await sendPlain(queue.url, 'from the application')
    const sqs = clientFor(await sessionContext(), 'sqs', (c) => new SQSClient(c))
    await expect(sqs.send(new PurgeQueueCommand({ QueueUrl: queue.url }))).rejects.toThrow(
      DyeGuardError,
    )
    const messages = await receivePlain(queue.url)
    expect(messages.map((m) => m.Body)).toEqual(['from the application'])
  })

  it('are shared by the runs in a session', async () => {
    const first = await dye.run((run) => run.aws.config)
    const second = await dye.run((run) => run.aws.config)
    expect(second.value).toBe(first.value)
    expect(first.value).toMatchObject({ endpoint, forcePathStyle: true })
    const ctx = { awsConfig: first.value, account: LOCALSTACK_ACCOUNT, log: createLogger('silent') }
    const make = (c: Record<string, unknown>) => new SQSClient(c)
    expect(clientFor(ctx, 'sqs', make)).toBe(clientFor(ctx, 'sqs', make))
  })

  it('send ExpectedBucketOwner, which LocalStack accepts but does not enforce', async () => {
    const ctx = await sessionContext()
    const status = (client: S3Client) =>
      client.send(new HeadObjectCommand({ Bucket: bucket, Key: 'nothing-here' })).then(
        () => 200,
        (e: { $metadata?: { httpStatusCode?: number } }) => e.$metadata?.httpStatusCode,
      )
    expect(await status(clientFor(ctx, 's3', (c) => new S3Client(c)))).toBe(404)

    // Real S3 answers 403 here. LocalStack 4.14 ignores the owner check, so it's only proven on
    // real AWS (M5); the header itself is checked in test/unit/aws/clients.test.ts.
    const wrongOwner = new S3Client({ ...ctx.awsConfig })
    guardClient(wrongOwner, 's3', { account: '111111111111' })
    expect(await status(wrongOwner)).toBe(404)
  })
})

describe('SQS resolution', () => {
  it('finds the queue URL by name and by ARN', async () => {
    const ctx = await sessionContext()
    const url = expect.stringContaining(`/${LOCALSTACK_ACCOUNT}/${queue.name}`)
    expect(await sqsAdapter.resolve(ctx, queue.name)).toMatchObject({
      name: queue.name,
      target: url,
      account: LOCALSTACK_ACCOUNT,
      fifo: false,
    })
    expect(await sqsAdapter.resolve(ctx, queue.arn)).toMatchObject({ target: url })
  })

  it('names a queue that does not exist', async () => {
    const ctx = await sessionContext()
    const error = (await sqsAdapter
      .resolve(ctx, `${res.prefix}-missing`)
      .catch((e: unknown) => e)) as Error
    expect(error).toBeInstanceOf(DyeConfigError)
    expect(error.message).toContain(`Queue ${res.prefix}-missing (account 000000000000, us-east-1)`)
  })
})
