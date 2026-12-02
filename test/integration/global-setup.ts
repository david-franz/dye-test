// Fails fast with a clear message when LocalStack isn't running. A few short tries rather than one
// long one, so a single connection that never completes its handshake doesn't fail the whole run.
export default async function setup(): Promise<void> {
  const endpoint = process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566'
  let reason = ''
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${endpoint}/_localstack/health`, {
        signal: AbortSignal.timeout(2_000),
      })
      if (res.ok) return
      reason = `health check returned ${res.status}`
    } catch (err) {
      reason = err instanceof Error ? err.message : String(err)
    }
  }
  throw new Error(
    `LocalStack isn't reachable at ${endpoint} (${reason}). Start it with "npm run localstack:up".`,
  )
}
