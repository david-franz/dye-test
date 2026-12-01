import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts'
import { describe, expect, it } from 'vitest'

const endpoint = process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566'

describe('LocalStack', () => {
  it('answers GetCallerIdentity with the LocalStack account', async () => {
    const sts = new STSClient({
      region: 'us-east-1',
      endpoint,
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    })

    const identity = await sts.send(new GetCallerIdentityCommand({}))

    expect(identity.Account).toBe('000000000000')
  })
})
