import type { Resolved } from '../../core/adapters'
import { DyeTapError } from '../../core/errors'
import type { TapAdapter } from '../../core/taps/types'
import { kinesisAdapter } from './index'

/** A Kinesis stream read directly, within a fixed read budget (spec §9.4). */
export const kinesisTapAdapter: TapAdapter = {
  service: 'kinesis',
  scheme: 'kinesis',
  resolve: (ctx, name) => kinesisAdapter.resolve(ctx, name),

  identity(target: Resolved) {
    return target.arn ?? target.target
  },

  async open() {
    throw new DyeTapError('Kinesis taps arrive in M3 step 3.')
  },
}
