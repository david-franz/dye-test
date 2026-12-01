import { globalSetup } from '../global-setup'

/**
 * Jest `globalSetup` module: `globalSetup: 'dye-test/jest/setup'`.
 *
 * Same responsibilities as the Vitest setup (spec §7.11). The broker is added in M3.
 */
export default async function setup(): Promise<void> {
  await globalSetup()
}
