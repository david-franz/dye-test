import { globalSetup } from '../global-setup'

/**
 * Where the setup leaves its teardown for `dye-test/jest/teardown`, which looks it up by the same
 * key. Jest runs both in one process. Not exported: a named export beside the default one would
 * make CommonJS consumers reach for `.default`.
 */
const TEARDOWN = Symbol.for('dye-test.jest-teardown')

/**
 * Jest `globalSetup` module: `globalSetup: 'dye-test/jest/setup'`.
 *
 * Same responsibilities as the Vitest setup (spec §7.11), including the tap broker. Pair it with
 * `globalTeardown: 'dye-test/jest/teardown'`, which stops the broker.
 */
export default async function setup(): Promise<void> {
  ;(globalThis as Record<symbol, unknown>)[TEARDOWN] = await globalSetup()
}
