import { globalSetup } from '../global-setup'

/**
 * Vitest `globalSetup` module: `globalSetup: ['dye-test/vitest/setup']`.
 *
 * Signs in and runs the account guard and readiness checks once, prints the banner, sweeps stale
 * taps, and starts the tap broker that every worker shares (spec §7.11, §9.2). The returned
 * function is Vitest's teardown: it stops the broker.
 */
export default async function setup(): Promise<() => Promise<void>> {
  return globalSetup()
}
