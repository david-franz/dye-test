import { awsConnector } from '../aws/connect'
import { awsReplayer } from '../aws/replay'
import { TAP_ADAPTERS } from '../aws/taps'
import type { EnvironmentConnector } from '../core/ports'
import { ensureReady, formatReadyResult } from '../core/ready'
import { formatBanner, SessionCache } from '../core/session'
import { autoSweep } from '../core/sweep'
import { startBroker } from '../core/taps/broker'
import { createTapHost, tapHostContext } from '../core/taps/session'

/**
 * Shared by the Vitest and Jest global setups (spec §7.11), before any worker starts:
 * - resolves credentials and runs the account guard once, so a missing login fails once;
 * - runs the readiness checks and prints the banner;
 * - sweeps the owner's stale taps;
 * - starts the tap broker, and tells workers where it is in `DYE_TEST_BROKER`.
 *
 * Returns the teardown, which stops the broker and releases its taps.
 */
export async function globalSetup(
  options: {
    connector?: EnvironmentConnector
    write?: (text: string) => void
    env?: NodeJS.ProcessEnv
  } = {},
): Promise<() => Promise<void>> {
  const env = options.env ?? process.env
  const sessions = new SessionCache(options.connector ?? awsConnector)
  const session = await sessions.get({ processEnv: env })
  const lines = [formatBanner(session)]
  for (const result of await ensureReady(session, { env })) lines.push(formatReadyResult(result))
  const write = options.write ?? ((text: string) => process.stdout.write(`${text}\n`))
  write(lines.join('\n'))

  await autoSweep(session, {
    tapAdapters: Object.values(TAP_ADAPTERS),
    replayer: awsReplayer,
    env,
  })
  const host = createTapHost(session, { env })
  const context = tapHostContext(session)
  const broker = await startBroker({
    host,
    adapters: TAP_ADAPTERS,
    guard: (arn) => context.guard.assertArn(arn),
    environment: session.info.name,
    account: session.info.accountId,
  })
  env.DYE_TEST_BROKER = JSON.stringify(broker.address)
  return async () => {
    if (env.DYE_TEST_BROKER === JSON.stringify(broker.address)) delete env.DYE_TEST_BROKER
    await broker.close()
    await host.close()
  }
}
