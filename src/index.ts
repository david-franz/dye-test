// Public entry point: `import { ... } from 'dye-test'`.
// src/core is cloud-neutral; this entry is where the AWS pieces get wired in (spec §3.1).

import { awsConnector } from './aws/connect'
import { createDye } from './core/dye'

/** Starts runs: `dye.run(flow, async (run) => { ... })` (spec §7.1). */
export const dye = createDye(awsConnector)

export type {
  CheckpointOptions,
  CheckpointRef,
  Decode,
  KeyContext,
  KeyValue,
  Observation,
  ObservationMatcher,
  PutOptions,
  PutResult,
  ReachOptions,
  RefContext,
  RefName,
  SourceRef,
} from './core/adapters'
export type {
  Fixture,
  FixtureContext,
  FixtureCreateContext,
  FixtureDefinition,
  Json,
} from './core/cleanup/fixture'
export { defineFixture } from './core/cleanup/fixture'
export type {
  ApiConfig,
  DyeConfig,
  EnvContext,
  EnvironmentConfig,
  EnvValue,
  ReadyCheck,
  ReadyContext,
} from './core/config/schema'
export { defineConfig } from './core/config/schema'
export type { Dye, RunOptions } from './core/dye'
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
export type { CheckpointMap, Flow, SourceMap } from './core/flow'
export { defineFlow } from './core/flow'
export type { Matcher } from './core/match/matcher'
export type { EnvInfo, Vars } from './core/ports'
export type { HttpExchange } from './core/run/exchanges'
export type { DyeFormat, DyeSpec } from './core/run/ids'
export type { EventuallyOptions, Run, RunReport, RunResult } from './core/run/run'
export type { Duration } from './core/time/duration'
export type { CleanupOutcome } from './core/trace/format'
export type { Span, Timestamp, TraceEntry, TraceKind, TraceStatus } from './core/trace/trace'
export { Trace } from './core/trace/trace'
export type { HttpClient, HttpResponse, Query, RequestOptions } from './http/client'
export { version } from './version'
