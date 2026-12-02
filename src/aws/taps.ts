import type { TapAdapter } from '../core/taps/types'
import { eventbridgeTapAdapter } from './eventbridge/tap'
import { kinesisTapAdapter } from './kinesis/tap'
import { logsTapAdapter } from './logs/tap'
import { snsTapAdapter } from './sns/tap'
import { sqsTapAdapter } from './sqs/tap'

/** Every tap adapter, by service: for the broker, sweep and `dye tail`. */
export const TAP_ADAPTERS: Readonly<Record<string, TapAdapter>> = {
  sns: snsTapAdapter,
  kinesis: kinesisTapAdapter,
  logs: logsTapAdapter,
  sqs: sqsTapAdapter,
  eventbridge: eventbridgeTapAdapter,
}

/** The tap adapter for a `dye tail` target's scheme. */
export function tapAdapterFor(scheme: string): TapAdapter | undefined {
  return Object.hasOwn(TAP_ADAPTERS, scheme) ? TAP_ADAPTERS[scheme] : undefined
}
