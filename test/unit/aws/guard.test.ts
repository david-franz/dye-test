import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts'
import { mockClient } from 'aws-sdk-client-mock'
import { describe, expect, it } from 'vitest'
import type { ResolvedCredentials } from '../../../src/aws/credentials'
import { assertArnAllowed, principalFromArn, verifyIdentity } from '../../../src/aws/guard'
import { createSigV4Signer } from '../../../src/aws/signer'
import { DyeAuthError, DyeGuardError } from '../../../src/core/errors'
import type { ResolvedEnvironment } from '../../../src/core/ports'

const dev: ResolvedEnvironment = {
  name: 'dev',
  kind: 'aws',
  region: 'ap-southeast-2',
  accountId: '111111111111',
  vars: {},
  allowedAccounts: ['111111111111'],
  createTaps: false,
}
const local: ResolvedEnvironment = {
  name: 'local',
  kind: 'localstack',
  region: 'us-east-1',
  endpoint: 'http://localhost:4566',
  emulatorAccountId: '000000000000',
  vars: {},
  allowedAccounts: [],
  createTaps: false,
}
const viaProfile: ResolvedCredentials = {
  credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
  via: 'profile:acme-dev (detected)',
  profile: { name: 'acme-dev', accountId: '111111111111', sso: true },
}

function sts(result: { Account?: string; Arn?: string } | Error) {
  const client = new STSClient({
    region: 'us-east-1',
    credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
  })
  const mock = mockClient(client)
  if (result instanceof Error) mock.on(GetCallerIdentityCommand).rejects(result)
  else mock.on(GetCallerIdentityCommand).resolves(result)
  return client
}

const named = (name: string, message: string, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(message), { name, ...extra })

describe('verifyIdentity', () => {
  it('returns the identity when the account matches', async () => {
    const identity = await verifyIdentity(
      dev,
      sts({ Account: '111111111111', Arn: 'arn:aws:sts::111111111111:assumed-role/Developer/me' }),
      viaProfile,
    )
    expect(identity).toEqual({
      account: '111111111111',
      arn: 'arn:aws:sts::111111111111:assumed-role/Developer/me',
      principal: 'Developer',
    })
  })

  it('refuses credentials for another account', async () => {
    const client = sts({
      Account: '999999999999',
      Arn: 'arn:aws:sts::999999999999:assumed-role/Prod/me',
    })
    const error = await verifyIdentity(dev, client, viaProfile).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DyeGuardError)
    expect((error as Error).message).toContain(
      'Environment "dev" expects account 111111111111, but the credentials are for account 999999999999',
    )
    expect((error as Error).message).toContain('via profile:acme-dev (detected)')
  })

  it('refuses an account that is not allowlisted, even if it matches', async () => {
    const client = sts({ Account: '111111111111', Arn: 'arn:aws:sts::111111111111:user/me' })
    await expect(
      verifyIdentity({ ...dev, allowedAccounts: [] }, client, viaProfile),
    ).rejects.toThrow("Account 111111111111 isn't in allowedAccounts")
  })

  it('checks the account LocalStack reports', async () => {
    const ok = sts({ Account: '000000000000', Arn: 'arn:aws:iam::000000000000:root' })
    await expect(
      verifyIdentity(local, ok, { credentials: {} as never, via: 'localstack' }),
    ).resolves.toMatchObject({
      account: '000000000000',
    })
    const odd = sts({ Account: '123456789012', Arn: 'arn:aws:iam::123456789012:root' })
    await expect(
      verifyIdentity(local, odd, { credentials: {} as never, via: 'localstack' }),
    ).rejects.toThrow('reported account 123456789012, expected 000000000000')
  })

  it('turns an expired SSO session into a DyeAuthError with the login command', async () => {
    const client = sts(
      named(
        'CredentialsProviderError',
        'The SSO session associated with this profile has expired.',
      ),
    )
    const error = await verifyIdentity(dev, client, viaProfile).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DyeAuthError)
    expect((error as Error).message).toBe(
      'AWS SSO session for profile "acme-dev" has expired or isn\'t signed in.\nRun: npx dye login dev',
    )
  })

  it('explains other credential problems', async () => {
    const client = sts(
      named('CredentialsProviderError', 'Could not load credentials from any providers'),
    )
    await expect(
      verifyIdentity(dev, client, { ...viaProfile, profile: undefined }),
    ).rejects.toThrow(
      'Couldn\'t get AWS credentials for environment "dev" (via profile:acme-dev (detected)): Could not load credentials',
    )
  })

  it('explains when LocalStack is not running', async () => {
    const client = sts(
      named('Error', 'connect ECONNREFUSED 127.0.0.1:4566', { code: 'ECONNREFUSED' }),
    )
    const error = await verifyIdentity(local, client, {
      credentials: {} as never,
      via: 'localstack',
    }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DyeGuardError)
    expect((error as Error).message).toContain(
      "LocalStack isn't reachable at http://localhost:4566.",
    )
  })
})

describe('ARN checks', () => {
  it('names the role or user', () => {
    expect(principalFromArn('arn:aws:sts::111111111111:assumed-role/TestRunner/ci-123')).toBe(
      'TestRunner',
    )
    expect(principalFromArn('arn:aws:iam::111111111111:user/dev/me')).toBe('user/dev/me')
    expect(principalFromArn('arn:aws:iam::000000000000:root')).toBe('root')
  })

  it('allows ARNs in allowed accounts, and ARNs without an account', () => {
    expect(() =>
      assertArnAllowed('arn:aws:sns:ap-southeast-2:111111111111:orders', ['111111111111']),
    ).not.toThrow()
    expect(() => assertArnAllowed('arn:aws:s3:::my-bucket', ['111111111111'])).not.toThrow()
    expect(() =>
      assertArnAllowed('arn:aws:sns:ap-southeast-2:999999999999:orders', ['111111111111']),
    ).toThrow("is in account 999999999999, which isn't in allowedAccounts")
    expect(() => assertArnAllowed('orders', [])).toThrow(DyeGuardError)
  })
})

describe('createSigV4Signer', () => {
  it('signs for execute-api and leaves Host to fetch', async () => {
    const sign = createSigV4Signer({
      credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret', sessionToken: 'token' },
      region: 'ap-southeast-2',
    })
    const headers = await sign({
      method: 'POST',
      url: new URL('https://abc.execute-api.ap-southeast-2.amazonaws.com/prod/skus?a=1&a=2'),
      headers: { 'content-type': 'application/json' },
      body: '{"x":1}',
    })
    expect(headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/ap-southeast-2\/execute-api\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
    )
    expect(headers['x-amz-date']).toMatch(/^\d{8}T\d{6}Z$/)
    expect(headers['x-amz-content-sha256']).toMatch(/^[0-9a-f]{64}$/)
    expect(headers['x-amz-security-token']).toBe('token')
    expect(headers.host).toBeUndefined()
  })
})
