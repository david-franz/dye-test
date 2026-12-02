import { STSClient } from '@aws-sdk/client-sts'
import type { Connection, EnvironmentConnector } from '../core/ports'
import { clientConfig, guardClient } from './clients'
import { pickProfile, resolveCredentials } from './credentials'
import { verifyIdentity } from './guard'
import { createSigV4Signer } from './signer'

/** Resolves credentials, runs the account guard, and builds client config (spec §5). */
export const awsConnector: EnvironmentConnector = {
  async connect(environment, options): Promise<Connection> {
    const credentials = await resolveCredentials(environment, options)
    const awsConfig: Record<string, unknown> = {
      region: environment.region,
      credentials: credentials.credentials,
      // Emulators get their endpoint. Real AWS ignores AWS_ENDPOINT_URL and endpoint_url settings,
      // so a variable left over from LocalStack work can't redirect a real run (spec §5.1).
      // Emulators also need path-style S3 addressing; other clients ignore the option.
      ...(environment.endpoint
        ? { endpoint: environment.endpoint, forcePathStyle: true }
        : { ignoreConfiguredEndpointUrls: true }),
    }
    if (environment.kind === 'aws') {
      const env = options.env ?? process.env
      const configured = Object.keys(env).filter((k) => k.startsWith('AWS_ENDPOINT_URL'))
      if (configured.length > 0) {
        options.log.warn(
          `${configured.join(', ')} ${configured.length === 1 ? 'is' : 'are'} set but ignored: environment "${environment.name}" is real AWS.`,
        )
      }
    }
    options.log.debug(`connecting to ${environment.name} via ${credentials.via}`)
    const sts = new STSClient(clientConfig(awsConfig))
    guardClient(sts, 'sts') // R1: only GetCallerIdentity
    const identity = await verifyIdentity(environment, sts, credentials)
    return {
      identity,
      via: credentials.via,
      awsConfig,
      createSigner: (signer) =>
        createSigV4Signer({
          credentials: credentials.credentials,
          region: signer?.region ?? environment.region,
          ...(signer?.service ? { service: signer.service } : {}),
        }),
    }
  },

  async loginProfile(environment, options) {
    const { profile, source } = await pickProfile(environment, options)
    return { profile: profile.name, via: `profile:${profile.name} (${source})`, sso: profile.sso }
  },
}
