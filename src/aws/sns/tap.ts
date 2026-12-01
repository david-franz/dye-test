import type { Resolved } from '../../core/adapters'
import { DyeTapError } from '../../core/errors'
import type { TapAdapter, TapOptions } from '../../core/taps/types'
import { snsAdapter } from './index'

/** An SNS topic observed through a dye-test queue subscribed to it (spec §9.3). */
export const snsTapAdapter: TapAdapter = {
  service: 'sns',
  scheme: 'sns',
  resolve: (ctx, name) => snsAdapter.resolve(ctx, name),

  identity(target: Resolved, options: TapOptions) {
    const filter = options.filter ?? 'none'
    // The dye-prefix policy is built from the correlate path, so it's part of what's shared.
    return `${target.arn ?? target.target}|${filter}${filter === 'dye-prefix' ? `|${options.correlate ?? ''}` : ''}`
  },

  async open() {
    throw new DyeTapError('SNS taps arrive in M3 step 2.')
  },
}
