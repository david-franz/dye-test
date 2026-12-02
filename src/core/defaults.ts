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
  /** Sweep replays ledgers older than this (spec §11.3). */
  ledgerMaxAgeMs: 3_600_000,
  /** How much of a request or response body is kept for diagnostics. */
  recordedBodyLimit: 64 * 1024,
  /** Taps (spec §9, §17). */
  taps: {
    /** A new SNS subscription on real AWS; to be measured (spec §20). */
    warmupMs: 10_000,
    /** Emulators deliver to a new subscription at once. */
    emulatorWarmupMs: 1_000,
    kinesisPollIntervalMs: 2_000,
    /** One FilterLogEvents per log group this often: 0.5 calls a second per group per host. */
    logsPollIntervalMs: 2_000,
    heartbeatMs: 5 * 60_000,
    maxIdleMs: 2 * 3_600_000,
    /** Windows start this long before the run (spec §7.5). */
    leadMs: 5_000,
    ringMaxCount: 5_000,
    ringMaxAgeMs: 2 * 60_000,
  },
} as const
