/**
 * Jest `globalTeardown` module: `globalTeardown: 'dye-test/jest/teardown'`.
 *
 * Will stop the broker started by the setup module (spec §9.2). Implemented in M3.
 */
export default async function teardown(): Promise<void> {}
