import { readFile } from 'node:fs/promises'
import { extname, relative, resolve } from 'node:path'
import { createJiti } from 'jiti'
import { type AwsAction, runAwsAction } from '../aws/aws-step'
import { checkpointFor, sourceFor } from '../aws/targets'
import type {
  CheckpointRef,
  NeverOptions,
  Observation,
  PutOptions,
  ReachOptions,
  SourceRef,
} from '../core/adapters'
import type { HttpCleanup } from '../core/cleanup/http'
import { DyeAssertionError, DyeConfigError, DyeTimeoutError } from '../core/errors'
import type { CheckpointMap, SourceMap } from '../core/flow'
import { describeMismatches, findMismatches } from '../core/match/matcher'
import type { Run, RunInternals } from '../core/run/run'
import { type Duration, parseDuration } from '../core/time/duration'
import { parseTarget } from '../core/uri'
import type { HttpResponse } from '../http/client'
import type { RequestSpec, StepSpec } from './load'
import { parseRequestLine } from './load'
import { interpolate, interpolateString, type Scope } from './template'

/** A run whose flow names are plain strings: YAML checks them at load, not at compile time. */
export type AnyRun = Run<SourceMap, CheckpointMap>

export interface StepEnv {
  run: AnyRun
  internals: RunInternals
  /** The scope as it is now: earlier steps' results are in it. */
  scope: () => Scope
  /** The scenario file's folder: `run:` modules and `file:` bodies are relative to it. */
  dir: string
  projectRoot: string
}

/** Runs one step and returns its result for `${steps.<id>…}` (spec §8.2). */
export async function runStep(env: StepEnv, step: StepSpec): Promise<unknown> {
  switch (step.kind) {
    case 'put':
      return put(env, step)
    case 'reach':
      return reach(env, step)
    case 'never':
      return never(env, step)
    case 'call':
      return call(env, step)
    case 'eventually':
      return eventually(env, step)
    case 'aws':
      return aws(env, step)
    case 'run':
      return runModule(env, step)
    case 'sleep':
      await env.run.sleep(value<Duration>(env, step.fields.sleep), { id: step.id })
      label(env, step)
      return null
  }
}

function value<T>(env: StepEnv, raw: unknown): T {
  return interpolate(raw, env.scope()) as T
}

function text(env: StepEnv, raw: unknown): string {
  return interpolateString(String(raw), env.scope())
}

/** The step's fields that were set, interpolated. */
function pick(env: StepEnv, fields: Readonly<Record<string, unknown>>, names: readonly string[]) {
  const out: Record<string, unknown> = {}
  for (const name of names) {
    if (fields[name] !== undefined) out[name] = value(env, fields[name])
  }
  return out
}

const PUT_OPTIONS = [
  'partitionKey',
  'explicitHashKey',
  'readback',
  'attributes',
  'subject',
  'groupId',
  'dedupId',
  'delay',
  'contentType',
  'metadata',
  'cleanup',
  'source',
  'detailType',
  'resources',
]

const CONTENT_TYPES: Record<string, string> = {
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.gz': 'application/gzip',
}

async function put(env: StepEnv, step: StepSpec): Promise<unknown> {
  const f = step.fields
  const target = text(env, f.put)
  const parsed = parseTarget(target)
  const options = pick(env, f, PUT_OPTIONS) as PutOptions
  let payload: unknown
  if (f.file !== undefined) {
    const file = resolve(env.dir, text(env, f.file))
    payload = new Uint8Array(await readFile(file))
    const type = CONTENT_TYPES[extname(file).toLowerCase()]
    if (options.contentType === undefined && type) options.contentType = type
  } else {
    payload = value(env, f.item ?? f.body)
  }
  if (parsed?.scheme === 's3' && parsed.key) options.key = parsed.key
  const source: string | SourceRef = parsed ? sourceFor(parsed) : target
  const result = await env.run.put(source, payload, { ...options, id: step.id })
  label(env, step)
  return toJson({ id: result.id, at: result.at, meta: result.meta })
}

/** A checkpoint ref for a URI target, or the flow name, plus the options to pass with it. */
function checkpoint(
  env: StepEnv,
  step: StepSpec,
  action: 'reach' | 'never',
): { checkpoint: string | CheckpointRef; options: Omit<ReachOptions, 'count'> } {
  const f = step.fields
  const target = text(env, f[action])
  const parsed = parseTarget(target)
  const common = pick(env, f, ['equals', 'match', 'interval', 'partitionKey', 'within'])
  if (!parsed) {
    // A flow name: correlate and key override the flow's checkpoint.
    return { checkpoint: target, options: { ...common, ...pick(env, f, ['correlate', 'key']) } }
  }
  return {
    checkpoint: checkpointFor(
      parsed,
      pick(env, f, ['correlate', 'filter', 'decode', 'key', 'timestampFrom', 'logs']),
    ),
    options: common,
  }
}

async function reach(env: StepEnv, step: StepSpec): Promise<unknown> {
  const { checkpoint: target, options } = checkpoint(env, step, 'reach')
  const count = step.fields.count !== undefined ? value<number>(env, step.fields.count) : undefined
  try {
    if (count === undefined) {
      return observation(await env.run.reach(target, { ...options, id: step.id }))
    }
    const seen = await env.run.reach(target, { ...options, id: step.id, count })
    return count > 1 ? { items: seen.map(observation) } : observation(seen[0] as Observation)
  } finally {
    label(env, step)
  }
}

async function never(env: StepEnv, step: StepSpec): Promise<null> {
  const { checkpoint: target, options } = checkpoint(env, step, 'never')
  try {
    await env.run.never(target, { ...(options as NeverOptions), id: step.id })
  } finally {
    label(env, step)
  }
  return null
}

/** An observation as a step result: JSON, without the service's raw record. */
function observation(o: Observation): unknown {
  const { raw: _raw, ...rest } = o
  return toJson(rest)
}

/** `call`, `eventually`'s request shorthand, and fixtures: the request with templates filled in. */
export function request(env: { scope: () => Scope }, spec: RequestSpec): HttpCleanup {
  const scope = env.scope()
  return {
    method: spec.method,
    target: interpolateString(spec.target, scope),
    ...(spec.api !== undefined ? { api: spec.api } : {}),
    ...(spec.headers ? { headers: interpolate(spec.headers, scope) } : {}),
    ...(spec.query ? { query: interpolate(spec.query, scope) as HttpCleanup['query'] } : {}),
    ...(spec.body !== undefined ? { body: toJson(interpolate(spec.body, scope)) as never } : {}),
  }
}

/** A step's request fields as a RequestSpec: the request line plus api, query, headers, body. */
function requestSpec(line: string, fields: Readonly<Record<string, unknown>>): RequestSpec {
  const parsed = parseRequestLine(line)
  if ('problem' in parsed) throw new DyeConfigError(parsed.problem)
  return {
    ...parsed,
    ...(typeof fields.api === 'string' ? { api: fields.api } : {}),
    ...(fields.query ? { query: fields.query as Record<string, unknown> } : {}),
    ...(fields.headers ? { headers: fields.headers as Record<string, string> } : {}),
    ...(fields.body !== undefined ? { body: fields.body } : {}),
  }
}

/** Sends a request through `run.api.<api>`, or `run.http` for an absolute URL. */
export async function send(
  run: AnyRun,
  req: HttpCleanup,
  timeout?: Duration,
): Promise<{ status: number; headers: Record<string, string>; body: unknown }> {
  const client = req.api ? run.api[req.api] : run.http
  if (!client) {
    throw new DyeConfigError(
      `api "${req.api}" isn't in the config's apis (${Object.keys(run.api).join(', ') || 'none'}).`,
    )
  }
  if (!req.api && !/^https?:\/\//i.test(req.target)) {
    throw new DyeConfigError(
      `${req.method} ${req.target} is a path, so it needs api: (one of the config's apis), or a full URL.`,
    )
  }
  const response: HttpResponse = await client.request({
    method: req.method,
    path: req.target,
    ...(req.headers ? { headers: req.headers } : {}),
    ...(req.query ? { query: req.query } : {}),
    ...(req.body !== undefined ? { body: req.body } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
  })
  return { status: response.status, headers: response.headers, body: response.body }
}

/** Fails with the path-by-path differences when `actual` doesn't match `expected`. */
export function expectMatch(expected: unknown, actual: unknown, what: string): void {
  if (expected === undefined) return
  const mismatches = findMismatches(expected, actual)
  if (mismatches.length > 0) {
    throw new DyeAssertionError(`${what} didn't match expect:\n${describeMismatches(mismatches)}`)
  }
}

async function call(env: StepEnv, step: StepSpec): Promise<unknown> {
  const req = request(env, requestSpec(String(step.fields.call), step.fields))
  const entry = env.run.trace.begin('call', step.id, step.name ?? `${req.method} ${req.target}`)
  try {
    const within =
      step.fields.within !== undefined ? value<Duration>(env, step.fields.within) : undefined
    const response = await send(env.run, req, within)
    expectMatch(value(env, step.fields.expect), response, `${req.method} ${req.target}`)
    env.run.trace.succeed(entry)
    return toJson(response)
  } catch (error) {
    env.run.trace.fail(entry, firstLines(error))
    throw error
  }
}

/** One attempt of what `eventually` repeats: a request, an `aws` call or a `run` module. */
async function attempt(env: StepEnv, step: StepSpec): Promise<unknown> {
  const nested = step.fields.eventually
  if (typeof nested === 'string') {
    return send(env.run, request(env, requestSpec(nested, step.fields)))
  }
  const inner = nested as Record<string, unknown>
  if ('call' in inner) return send(env.run, request(env, requestSpec(String(inner.call), inner)))
  if ('aws' in inner) return awsAction(env, value<AwsAction>(env, inner.aws))
  return callModule(env, text(env, inner.run), value(env, inner.with))
}

async function eventually(env: StepEnv, step: StepSpec): Promise<unknown> {
  const f = step.fields
  const nested = f.eventually as string | Record<string, unknown>
  const what =
    typeof nested === 'string'
      ? nested
      : 'call' in nested
        ? String(nested.call)
        : 'aws' in nested
          ? `aws ${(nested.aws as AwsAction).service} ${(nested.aws as AwsAction).command}`
          : `run ${String(nested.run)}`
  try {
    const result = await env.run.eventually(
      step.id,
      async () => {
        const result = await attempt(env, step)
        expectMatch(value(env, f.expect), result, interpolateString(what, env.scope()))
        return result
      },
      pick(env, f, ['within', 'interval']),
    )
    return toJson(result)
  } finally {
    const entry = env.run.trace.get(step.id)
    // Requests relabel the entry with their path; other kinds say what they ran.
    if (entry && (step.name || (typeof nested !== 'string' && !('call' in nested)))) {
      entry.label = step.name ?? interpolateString(what, env.scope())
    }
  }
}

function awsAction(env: StepEnv, action: AwsAction, within?: Duration) {
  const signal =
    within !== undefined
      ? AbortSignal.any([env.run.signal, AbortSignal.timeout(parseDuration(within, 'within'))])
      : env.run.signal
  return runAwsAction(
    {
      awsConfig: env.run.aws.config,
      assertArn: (arn) => env.internals.adapterContext().guard.assertArn(arn),
      projectRoot: env.projectRoot,
      signal,
    },
    action,
  )
}

async function aws(env: StepEnv, step: StepSpec): Promise<unknown> {
  const action = value<AwsAction>(env, step.fields.aws)
  const entry = env.run.trace.begin(
    'call',
    step.id,
    step.name ?? `aws ${action.service} ${action.command}`,
  )
  try {
    const within =
      step.fields.within !== undefined ? value<Duration>(env, step.fields.within) : undefined
    const result = await awsAction(env, action, within)
    expectMatch(value(env, step.fields.expect), result, `aws ${action.service} ${action.command}`)
    env.run.trace.succeed(entry)
    return toJson(result)
  } catch (error) {
    env.run.trace.fail(entry, firstLines(error))
    throw error
  }
}

/** Loads a `run:` module next to the scenario and calls its default export with `(run, with)`. */
async function callModule(env: StepEnv, path: string, args: unknown): Promise<{ value: unknown }> {
  const file = resolve(env.dir, path)
  let fn: unknown
  try {
    fn = await createJiti(file, { moduleCache: false }).import(file, { default: true })
  } catch (error) {
    throw new DyeConfigError(`Couldn't load ${path}: ${(error as Error).message}`, { cause: error })
  }
  if (typeof fn !== 'function') {
    throw new DyeConfigError(
      `${path} must export a default function (run, args) => …, for the run step.`,
    )
  }
  return { value: await fn(env.run, args) }
}

async function runModule(env: StepEnv, step: StepSpec): Promise<unknown> {
  const path = text(env, step.fields.run)
  const entry = env.run.trace.begin(
    'step',
    step.id,
    step.name ?? `run ${relative(env.dir, resolve(env.dir, path)) || path}`,
  )
  try {
    const within =
      step.fields.within !== undefined ? value<Duration>(env, step.fields.within) : undefined
    const work = callModule(env, path, value(env, step.fields.with))
    const result =
      within !== undefined
        ? await deadline(work, parseDuration(within, 'within'), path)
        : await work
    env.run.trace.succeed(entry)
    return toJson(result)
  } catch (error) {
    env.run.trace.fail(entry, firstLines(error))
    throw error
  }
}

function deadline<T>(work: Promise<T>, ms: number, path: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new DyeTimeoutError(`run ${path} took longer than ${ms}ms.`)),
      ms,
    )
  })
  return Promise.race([work, late]).finally(() => clearTimeout(timer))
}

/** Puts a step's `name` on the trace entry a run method made. */
function label(env: StepEnv, step: StepSpec): void {
  const entry = env.run.trace.get(step.id)
  if (entry && step.name) entry.label = step.name
}

function firstLines(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.split('\n').slice(0, 3).join('\n')
}

/**
 * A value as plain JSON: dates as ISO strings, bytes as base64, big integers as strings. Step
 * results are JSON (spec §8.2), and so is what reports keep.
 */
export function toJson(value: unknown): unknown {
  if (value === null || value === undefined) return value ?? null
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64')
  if (typeof value === 'bigint') return value.toString()
  if (Array.isArray(value)) return value.map(toJson)
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined && typeof item !== 'function') out[key] = toJson(item)
    }
    return out
  }
  return value
}
