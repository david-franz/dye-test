import { vi } from 'vitest'
import type {
  Connection,
  EnvironmentConnector,
  ResolvedEnvironment,
  SharedLedgerStore,
} from '../../src/core/ports'

/** A shared ledger store in memory, with what was asked of it. */
export function memoryLedgerStore(
  options: { fail?: Error } = {},
): SharedLedgerStore & { documents: Map<string, string>; settings?: unknown } {
  const documents = new Map<string, string>()
  const check = () => {
    if (options.fail) throw options.fail
  }
  return {
    location: 's3://ledger-bucket/dye-test/ledger/',
    documents,
    async write(runId, body) {
      check()
      documents.set(runId, body)
    },
    async remove(runId) {
      check()
      documents.delete(runId)
    },
    async list() {
      check()
      return [...documents].map(([runId, body]) => ({ runId, body }))
    },
  }
}

/** A connector that "connects" without AWS, recording what it was asked. */
export function fakeConnector(
  options: {
    fail?: Error
    sso?: boolean
    profile?: string
    ledgerStore?: SharedLedgerStore & { settings?: unknown }
  } = {},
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
      ...(options.ledgerStore
        ? {
            createLedgerStore: (settings: { bucket: string; prefix: string }) => {
              const store = options.ledgerStore as SharedLedgerStore & { settings?: unknown }
              store.settings = settings
              return store
            },
          }
        : {}),
    }
  })
  const loginProfile = vi.fn(async () => ({
    profile: options.profile ?? 'acme-dev',
    via: `profile:${options.profile ?? 'acme-dev'} (detected)`,
    sso: options.sso ?? true,
  }))
  return { connect, loginProfile }
}
