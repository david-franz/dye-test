import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts'
import { mockClient } from 'aws-sdk-client-mock'
import { afterEach, describe, expect, it } from 'vitest'
import { awsConnector } from '../../../src/aws/connect'
import type { ResolvedEnvironment } from '../../../src/core/ports'

const sts = mockClient(STSClient)

afterEach(() => {
  sts.reset()
})

const dev: ResolvedEnvironment = {
  name: 'dev',
  kind: 'aws',
  region: 'ap-southeast-2',
  accountId: '111111111111',
  vars: {},
  allowedAccounts: ['111111111111'],
  createTaps: false,
}

describe('awsConnector.connect', () => {
  it('ignores configured endpoint URLs for real AWS, and says so', async () => {
    sts.on(GetCallerIdentityCommand).resolves({
      Account: '111111111111',
      Arn: 'arn:aws:sts::111111111111:assumed-role/TestRunner/ci',
    })
    const warnings: string[] = []
    const connection = await awsConnector.connect(dev, {
      env: {
        AWS_ACCESS_KEY_ID: 'x',
        AWS_SECRET_ACCESS_KEY: 'y',
        AWS_ENDPOINT_URL: 'http://localhost:4566',
      },
      log: { debug: () => {}, info: () => {}, warn: (m) => warnings.push(m) },
    })
    expect(connection.awsConfig).toMatchObject({
      region: 'ap-southeast-2',
      ignoreConfiguredEndpointUrls: true,
    })
    expect(connection.awsConfig.endpoint).toBeUndefined()
    expect(connection.via).toBe('environment credentials')
    expect(connection.identity.principal).toBe('TestRunner')
    expect(warnings).toEqual([
      'AWS_ENDPOINT_URL is set but ignored: environment "dev" is real AWS.',
    ])
  })

  it('points emulators at their endpoint', async () => {
    sts
      .on(GetCallerIdentityCommand)
      .resolves({ Account: '000000000000', Arn: 'arn:aws:iam::000000000000:root' })
    const connection = await awsConnector.connect(
      {
        ...dev,
        name: 'local',
        kind: 'localstack',
        endpoint: 'http://localstack:4566',
        emulatorAccountId: '000000000000',
      },
      { env: {}, log: { debug: () => {}, info: () => {}, warn: () => {} } },
    )
    expect(connection.awsConfig).toMatchObject({ endpoint: 'http://localstack:4566' })
    expect(connection.awsConfig.ignoreConfiguredEndpointUrls).toBeUndefined()
    expect(connection.via).toBe('localstack')
  })
})
