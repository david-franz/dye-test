import { awsConnector } from '../aws/connect'
import type { EnvironmentConnector } from '../core/ports'
import { ensureReady, formatReadyResult } from '../core/ready'
import { formatBanner, SessionCache } from '../core/session'

/**
 * Shared by the Vitest and Jest global setups (spec §7.11): resolve credentials and run the account
 * guard once, run the readiness checks, and print the banner, before any worker starts. A missing
 * login or an environment that isn't ready fails the whole run once, with one clear message.
 * The broker and the sweep of stale taps join this in M3.
 */
export async function globalSetup(
  options: { connector?: EnvironmentConnector; write?: (text: string) => void } = {},
): Promise<void> {
  const sessions = new SessionCache(options.connector ?? awsConnector)
  const session = await sessions.get()
  const lines = [formatBanner(session)]
  for (const result of await ensureReady(session)) lines.push(formatReadyResult(result))
  const write = options.write ?? ((text: string) => process.stdout.write(`${text}\n`))
  write(lines.join('\n'))
}
