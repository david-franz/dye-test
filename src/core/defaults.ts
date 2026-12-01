/** Built-in defaults (spec §17). Config can override the user-facing ones. */
export const DEFAULTS = {
  withinMs: 30_000,
  runTimeoutMs: 5 * 60_000,
  /** `eventually` when no interval is set: 500 ms, ×1.5, max 5 s. */
  eventuallyBackoff: { initialMs: 500, factor: 1.5, maxMs: 5_000 },
  /** Lookup checkpoints when no interval is set: 250 ms, ×1.5, max 2 s. */
  lookupBackoff: { initialMs: 250, factor: 1.5, maxMs: 2_000 },
  httpTimeoutMs: 10_000,
  cleanupEntryTimeoutMs: 30_000,
  cleanupTotalTimeoutMs: 120_000,
  /** How much of a request or response body is kept for diagnostics. */
  recordedBodyLimit: 64 * 1024,
} as const
