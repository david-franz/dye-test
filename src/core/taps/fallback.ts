// Watching a checkpoint through the logs of the services that consume it, when its own tap can't
// open (spec §9.9): taps are off and it would create resources, or the resource is never read.

import type { TapAdapter, TapFallback, TapHandle, TapStats } from './types'

/** What a checkpoint seen through logs can't show. Each is in the report and the first warning. */
export function fallbackCaveats(fallback: TapFallback): string[] {
  return [
    'it shows that a consumer received the message, one step after the resource itself',
    "its time is when the consumer logged it, so it's approximate",
    '`match` only applies where a consumer logs its whole event',
    ...fallback.unseen.map((what) => `not seen: ${what}`),
  ]
}

/** `logs /aws/lambda/a (subscriber of x), /aws/lambda/b (reads y)`. */
export function describeRoutes(fallback: TapFallback): string {
  return `logs ${fallback.routes.map((r) => `${r.target.name} (${r.why})`).join(', ')}`
}

/** Why a tap can't open, for the warning: "createTaps is off" or the adapter's own reason. */
export function whyNotDirect(adapter: TapAdapter): string {
  return adapter.logsOnly ?? 'createTaps is off'
}

/** Several log groups' taps, as one handle: one buffer, one coverage, summed stats. */
export function combineHandles(handles: readonly TapHandle[]): TapHandle {
  return {
    createdAt: Math.min(...handles.map((h) => h.createdAt)),
    coversFrom: () => Math.max(...handles.map((h) => h.coversFrom())),
    watch: (values) => {
      for (const h of handles) h.watch?.(values)
    },
    pause: () => {
      for (const h of handles) h.pause()
    },
    resume: () => {
      for (const h of handles) h.resume()
    },
    stats: () => {
      const all = handles.map((h) => h.stats())
      const total: TapStats = { received: 0, throttles: 0, errors: 0 }
      for (const s of all) {
        total.received += s.received
        total.throttles += s.throttles
        total.errors += s.errors
        if (s.lastErrorAt !== undefined && s.lastErrorAt >= (total.lastErrorAt ?? 0)) {
          total.lastErrorAt = s.lastErrorAt
          if (s.lastError !== undefined) total.lastError = s.lastError
        }
      }
      return total
    },
    release: async () => {
      await Promise.all(handles.map((h) => h.release()))
    },
  }
}
