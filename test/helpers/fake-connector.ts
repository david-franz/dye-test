import { vi } from 'vitest'
import type { Connection, EnvironmentConnector, ResolvedEnvironment } from '../../src/core/ports'

/** A connector that "connects" without AWS, recording what it was asked. */
export function fakeConnector(
  options: { fail?: Error; sso?: boolean; profile?: string } = {},
): EnvironmentConnector & {
  connect: ReturnType<typeof vi.fn>
  loginProfile: ReturnType<typeof vi.fn>
} {
  const connect = vi.fn(async (environment: ResolvedEnvironment): Promise<Connection> => {
    if (options.fail) throw options.fail
    const account = environment.accountId ?? environment.emulatorAccountId ?? '000000000000'
    return {
      identity: {
        account,
        arn: `arn:aws:sts::${account}:assumed-role/Developer/me`,
        principal: 'Developer',
      },
      via: environment.kind === 'aws' ? 'profile:fake (detected)' : environment.kind,
      awsConfig: {
        region: environment.region,
        ...(environment.endpoint ? { endpoint: environment.endpoint } : {}),
      },
      createSigner: (signer) => async (request) => ({
        'x-fake-signature': `${signer?.service ?? 'execute-api'} ${request.method} ${request.url.pathname}`,
      }),
    }
  })
  const loginProfile = vi.fn(async () => ({
    profile: options.profile ?? 'acme-dev',
    via: `profile:${options.profile ?? 'acme-dev'} (detected)`,
    sso: options.sso ?? true,
  }))
  return { connect, loginProfile }
}
