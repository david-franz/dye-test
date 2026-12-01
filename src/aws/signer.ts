import { Sha256 } from '@aws-crypto/sha256-js'
import { SignatureV4 } from '@smithy/signature-v4'
import type { AwsCredentialIdentity, AwsCredentialIdentityProvider } from '@smithy/types'
import type { RequestSigner } from '../http/client'

/** A SigV4 signer for HTTP APIs with `sigv4` set (spec §7.9). Defaults to `execute-api`. */
export function createSigV4Signer(options: {
  credentials: AwsCredentialIdentity | AwsCredentialIdentityProvider
  region: string
  service?: string
}): RequestSigner {
  const signer = new SignatureV4({
    credentials: options.credentials,
    region: options.region,
    service: options.service ?? 'execute-api',
    sha256: Sha256,
  })
  return async (request) => {
    const query: Record<string, string | string[]> = {}
    for (const key of new Set(request.url.searchParams.keys())) {
      const values = request.url.searchParams.getAll(key)
      query[key] = values.length === 1 ? (values[0] ?? '') : values
    }
    const signed = await signer.sign({
      method: request.method,
      protocol: request.url.protocol,
      hostname: request.url.hostname,
      ...(request.url.port ? { port: Number(request.url.port) } : {}),
      path: request.url.pathname,
      query,
      headers: { ...request.headers, host: request.url.host },
      ...(request.body !== undefined ? { body: request.body } : {}),
    })
    // fetch sets Host itself; the signature already covers it.
    const { host: _host, ...headers } = signed.headers
    return headers
  }
}
