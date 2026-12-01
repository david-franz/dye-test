import { globalSetup } from '../global-setup'

/**
 * Vitest `globalSetup` module: `globalSetup: ['dye-test/vitest/setup']`.
 *
 * Resolves credentials, runs the account guard and readiness checks, and prints the banner once
 * before tests start (spec §7.11). The broker and the stale-tap sweep are added in M3.
 */
export default async function setup(): Promise<void> {
  await globalSetup()
}
