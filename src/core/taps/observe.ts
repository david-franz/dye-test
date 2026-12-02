// What a run does with a tap (spec §7.5, §7.6, §9.6): check the tap covers the run, wait for
// correlated observations, apply `match`, and explain a miss.

import type { Observation, ObservationMatcher } from '../adapters'
import { DyeTapError } from '../errors'
import { describeMismatches, findMismatches } from '../match/matcher'
import type { Clock } from '../time/clock'
import { formatDuration } from '../time/duration'
import { CONTAINS } from './buffer'
import type { TapDiagnosis, TapInfo, TapService, WaitItem } from './types'

/** What the tap logic needs from a run. */
export interface TapRunState {
  runId: string
  startedAt: number
  /** When the run first did something that could produce a message: a fixture or a put. */
  firstActionAt(): number | undefined
  clock: Clock
  signal: AbortSignal
  leadMs: number
  taps: TapService
}

/** Why an observation fails `match`, or undefined if it matches. */
export function mismatch(
  match: ObservationMatcher | undefined,
  observation: Observation,
): string | undefined {
  if (match === undefined) return undefined
  if (typeof match === 'function') {
    return (match as (o: Observation) => boolean)(observation) ? undefined : 'match returned false'
  }
  const mismatches = findMismatches(match, observation)
  return mismatches.length > 0
    ? describeMismatches(mismatches, 3).replaceAll('\n', '; ')
    : undefined
}

export function toObservation(checkpoint: string, item: WaitItem): Observation {
  const { key: _key, ...seen } = item.observation
  return { checkpoint, ...seen, duplicates: item.duplicates }
}

/** `+10.2s` from the run's start. */
function offset(state: TapRunState, ms: number): string {
  const relative = ms - state.startedAt
  return `${relative < 0 ? '' : '+'}${formatDuration(relative)}`
}

/**
 * Makes sure a tap sees everything the run could produce (spec §7.5): if the run has already acted
 * before the tap covers it, a message could have been missed, so this throws. Otherwise it waits
 * for warm-up. Returns how long it waited.
 */
export async function ensureCovered(state: TapRunState, info: TapInfo): Promise<number> {
  const first = state.firstActionAt()
  if (first !== undefined && info.coversFrom > first) {
    throw new DyeTapError(
      `The tap on ${info.label} only sees messages from ${offset(state, info.coversFrom)}, but this run's first fixture or put was at ${offset(state, first)}, so it could have missed the message.`,
      {
        hint: 'Open taps before the run acts: put the checkpoint in the flow, or call await run.tap(checkpoint) before the fixture or put.',
      },
    )
  }
  const wait = info.coversFrom - state.clock.now()
  if (wait > 0) await state.clock.sleep(wait, state.signal)
  return Math.max(0, wait)
}

export interface MatchQuery {
  checkpoint: string
  tapId: string
  path: string
  value: string
  match: ObservationMatcher | undefined
  /** Stop after this many matching observations. */
  count: number
  deadline: number
  /**
   * Watched through logs (spec §9.9): `match` only passes for a line a consumer's whole event was
   * unwrapped from, since any other line doesn't hold the message.
   */
  viaLogs?: boolean
}

export interface MatchOutcome {
  matched: Observation[]
  /** Correlated, but failed `match`. */
  nearMisses: { observation: Observation; problem: string }[]
  timedOut: boolean
}

/** Collects correlated observations until `count` match or the deadline passes. */
export async function collectMatches(state: TapRunState, query: MatchQuery): Promise<MatchOutcome> {
  const matched: Observation[] = []
  const nearMisses: MatchOutcome['nearMisses'] = []
  let cursor = 0
  for (;;) {
    const result = await state.taps.wait(
      {
        runId: state.runId,
        tapId: query.tapId,
        path: query.path,
        value: query.value,
        afterSeq: cursor,
        windowStart: state.startedAt - state.leadMs,
        deadline: query.deadline,
      },
      state.signal,
    )
    cursor = result.cursor
    for (const item of result.items) {
      const observation = toObservation(query.checkpoint, item)
      const problem =
        query.viaLogs && query.match !== undefined && observation.meta.unwrapped === false
          ? "a consumer logged the dye, but not its whole event, so `match` can't be checked through its logs"
          : mismatch(query.match, observation)
      if (problem) nearMisses.push({ observation, problem })
      else matched.push(observation)
    }
    if (matched.length >= query.count) return { matched, nearMisses, timedOut: false }
    if (state.clock.now() >= query.deadline) return { matched, nearMisses, timedOut: true }
    state.signal.throwIfAborted()
  }
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/**
 * The lines under a tap step that timed out (spec §9.6, §14), e.g.
 * `tap live 3h12m · 214 messages seen · 0 matched $.body.orderId` and the near misses.
 */
export function describeMiss(
  state: TapRunState,
  diagnosis: TapDiagnosis,
  outcome: MatchOutcome,
  query: { path: string; count: number },
): string[] {
  // `contains` reads as "contained the dye", a path as "matched $.body.orderId".
  const matchedWhat = query.path === CONTAINS ? 'contained the dye' : `matched ${query.path}`
  const lines = [
    [
      `tap live ${formatDuration(Math.max(0, state.clock.now() - diagnosis.createdAt))}`,
      `${plural(diagnosis.seen, 'message')} seen`,
      `${diagnosis.correlated} ${matchedWhat}`,
    ].join(' · '),
  ]
  if (query.count > 1 && outcome.matched.length > 0) {
    lines.push(`found ${outcome.matched.length} of ${query.count}`)
  }
  const first = outcome.nearMisses[0]
  if (first) {
    lines.push(
      `near miss: ${plural(outcome.nearMisses.length, 'message')} ${matchedWhat} but not \`match\`: ${first.problem}`,
    )
  }
  for (const { path, count } of diagnosis.elsewhere.slice(0, 3)) {
    lines.push(
      `near miss: dye found at ${path} in ${plural(count, 'message')}, check \`correlate\``,
    )
  }
  if (diagnosis.seen === 0) {
    lines.push(
      "silent tap: no messages during the window; the source was idle, or the tap isn't receiving",
    )
  }
  const { stats } = diagnosis
  if (stats.throttles > 0) {
    lines.push(
      `throttled: ${plural(stats.throttles, 'read')} refused, which may also be slowing the system under test`,
    )
  }
  if (stats.errors > 0) {
    lines.push(`tap errors: ${stats.errors}${stats.lastError ? `, last: ${stats.lastError}` : ''}`)
  }
  return lines
}
