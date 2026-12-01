// Public entry point: `import { ... } from 'dye-test'`.
// src/core is cloud-neutral; this entry is where the AWS pieces get wired in (spec §3.1).

export type { DyeErrorCode, DyeErrorOptions } from './core/errors'
export {
  DyeAssertionError,
  DyeAuthError,
  DyeCleanupError,
  DyeConfigError,
  DyeError,
  DyeGuardError,
  DyeHttpError,
  DyeNotReadyError,
  DyeTapError,
  DyeTimeoutError,
} from './core/errors'
export type { Matcher } from './core/match/matcher'
export type { HttpExchange } from './core/run/exchanges'
export type { DyeFormat, DyeSpec } from './core/run/ids'
export type { EventuallyOptions, Run, RunReport, RunResult } from './core/run/run'
export type { Duration } from './core/time/duration'
export type { CleanupOutcome } from './core/trace/format'
export type { Span, Timestamp, TraceEntry, TraceKind, TraceStatus } from './core/trace/trace'
export { Trace } from './core/trace/trace'
export type { HttpClient, HttpResponse, Query, RequestOptions } from './http/client'
export { version } from './version'
