const TEARDOWN = Symbol.for('dye-test.jest-teardown')

/**
 * Jest `globalTeardown` module: `globalTeardown: 'dye-test/jest/teardown'`.
 *
 * Stops the tap broker started by `dye-test/jest/setup` (spec §9.2).
 */
export default async function teardown(): Promise<void> {
  const holder = globalThis as Record<symbol, unknown>
  const stop = holder[TEARDOWN] as (() => Promise<void>) | undefined
  delete holder[TEARDOWN]
  await stop?.()
}
