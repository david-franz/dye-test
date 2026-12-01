// Fails fast with a clear message when LocalStack isn't running.
export default async function setup(): Promise<void> {
  const endpoint = process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566'
  try {
    const res = await fetch(`${endpoint}/_localstack/health`, {
      signal: AbortSignal.timeout(5_000),
    })
    if (!res.ok) throw new Error(`health check returned ${res.status}`)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    throw new Error(
      `LocalStack isn't reachable at ${endpoint} (${reason}). Start it with "npm run localstack:up".`,
    )
  }
}
