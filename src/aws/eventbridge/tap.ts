import { DyeTapError } from '../../core/errors'
import type { TapAdapter } from '../../core/taps/types'
import { logsFallback } from '../discover'
import { eventbridgeAdapter } from './index'

/**
 * An EventBridge bus as a checkpoint, watched through the logs of its rules' targets (spec §9.9).
 * Watching a bus directly needs a temporary rule of dye-test's own (M5 step 5).
 */
export const eventbridgeTapAdapter: TapAdapter = {
  service: 'eventbridge',
  scheme: 'eventbridge',
  logsOnly: "watching a bus directly needs a rule of dye-test's own, which isn't built yet",
  resolve: (ctx, name) => eventbridgeAdapter.resolve(ctx, name),
  identity: (target) => target.arn ?? target.target,
  fallback: (ctx, target, options) => logsFallback(ctx, 'eventbridge', target, options),
  async open() {
    throw new DyeTapError('EventBridge buses are only watched through logs for now.')
  },
}
