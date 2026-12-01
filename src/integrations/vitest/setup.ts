/**
 * Vitest `globalSetup` module: `globalSetup: ['dye-test/vitest/setup']`.
 *
 * Will resolve credentials, run the account guard and readiness checks, print the banner,
 * sweep stale taps and start the broker (spec §7.11). Implemented in M1 and M3.
 */
export default async function setup(): Promise<void> {}
