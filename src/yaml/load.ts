import { readFile } from 'node:fs/promises'
import { relative } from 'node:path'
import { isMap, isPair, isScalar, LineCounter, type Node, parseDocument } from 'yaml'
import type { z } from 'zod'
import { DyeConfigError } from '../core/errors'
import { formatPath, getPath, type PathSegment } from '../core/match/path'
import type { DyeSpec } from '../core/run/ids'
import type { Duration } from '../core/time/duration'
import { parseTarget, type Scheme } from '../core/uri'
import {
  assertion,
  inlineFixture,
  nestedAws,
  nestedCall,
  nestedRun,
  STEP_KINDS,
  STEP_SCHEMAS,
  type StepKind,
  scenarioShape,
  useFixture,
} from './schema'
import { type Reference, RUN_START_ROOTS, referencesIn } from './template'

export interface Position {
  line: number
  col: number
}

export interface Problem extends Position {
  file: string
  message: string
}

/** A step as written, templates and all, with where it is. */
export interface StepSpec {
  kind: StepKind
  /** `id`, or `step<N>` / `cleanup<N>` by position. Also the step's trace id. */
  id: string
  name?: string
  section: 'steps' | 'cleanup'
  /** Its position in its section, from 0. */
  index: number
  fields: Readonly<Record<string, unknown>>
  at: Position
}

export interface RequestSpec {
  method: string
  /** A path for `api`, or an absolute URL; may hold templates. */
  target: string
  api?: string
  query?: Record<string, unknown>
  headers?: Record<string, string>
  body?: unknown
  expect?: unknown
}

export type FixtureSpec =
  | { kind: 'use'; id: string; use: string; with?: unknown; at: Position }
  | {
      kind: 'inline'
      id: string
      create: RequestSpec
      /** Names → paths into the create result. Without it, the result's body is the data. */
      data?: Record<string, string>
      delete?: RequestSpec
      at: Position
    }

export interface LatencySpec {
  from: string
  to: string
  under?: Duration
  warnOver?: Duration
  at: Position
}

export interface LoadedScenario {
  file: string
  name: string
  description?: string
  tags: readonly string[]
  environments?: readonly string[]
  flow?: string
  vars: Readonly<Record<string, unknown>>
  dyes?: Record<string, DyeSpec>
  timeout?: Duration
  within?: Duration
  fixtures: readonly FixtureSpec[]
  steps: readonly StepSpec[]
  cleanup: readonly StepSpec[]
  assert: readonly LatencySpec[]
}

export interface LoadResult {
  scenario?: LoadedScenario
  problems: Problem[]
}

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']

/** Put fields that only some targets take (spec §7.3). The rest go anywhere. */
const PUT_FIELDS: Record<string, readonly Scheme[]> = {
  item: ['dynamodb'],
  file: ['s3'],
  partitionKey: ['kinesis'],
  explicitHashKey: ['kinesis'],
  readback: ['kinesis'],
  attributes: ['sqs', 'sns'],
  subject: ['sns'],
  groupId: ['sqs', 'sns'],
  dedupId: ['sqs', 'sns'],
  delay: ['sqs'],
  contentType: ['s3'],
  metadata: ['s3'],
  cleanup: ['s3', 'dynamodb'],
  source: ['eventbridge'],
  detailType: ['eventbridge'],
  resources: ['eventbridge'],
}

/** Reach and never fields that only some checkpoints take (spec §7.4, §7.5). */
const OBSERVE_FIELDS: Record<string, readonly Scheme[]> = {
  correlate: ['sns', 'kinesis', 'logs'],
  equals: ['sns', 'kinesis', 'logs'],
  count: ['sns', 'kinesis', 'logs'],
  filter: ['sns'],
  partitionKey: ['kinesis'],
  decode: ['sns', 'kinesis', 's3'],
  key: ['dynamodb', 's3'],
  interval: ['dynamodb', 's3'],
  timestampFrom: ['dynamodb'],
}

/** The fields of a tap that decide which tap it is, so they're evaluated before fixtures exist. */
const TAP_IDENTITY_FIELDS = ['reach', 'never', 'correlate', 'filter', 'decode']

/** Reads and checks a scenario file (spec §8). */
export async function loadScenarioFile(file: string): Promise<LoadResult> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    return {
      problems: [{ file, line: 1, col: 1, message: `can't read it: ${(error as Error).message}` }],
    }
  }
  return parseScenario(text, file)
}

/** Loads a scenario, throwing a DyeConfigError that lists every problem. */
export async function loadScenario(file: string): Promise<LoadedScenario> {
  const { scenario, problems } = await loadScenarioFile(file)
  if (!scenario || problems.length > 0) {
    throw new DyeConfigError(
      `${displayPath(file)} isn't a valid scenario:\n${formatProblems(problems)}`,
    )
  }
  return scenario
}

/** `file:line:col: message`, one per line. */
export function formatProblems(problems: readonly Problem[]): string {
  return problems.map((p) => `  ${displayPath(p.file)}:${p.line}:${p.col}: ${p.message}`).join('\n')
}

export function displayPath(file: string): string {
  const rel = relative(process.cwd(), file)
  return rel && !rel.startsWith('..') ? rel : file
}

/** Parses and checks a scenario's text. Every problem is reported, with its line and column. */
export function parseScenario(text: string, file: string): LoadResult {
  const lineCounter = new LineCounter()
  const doc = parseDocument(text, { lineCounter, prettyErrors: false, uniqueKeys: true })
  const problems: Problem[] = []
  const pos = (offset: number | undefined): Position => {
    const { line, col } = lineCounter.linePos(offset ?? 0)
    return { line, col }
  }
  for (const error of doc.errors) {
    const at = pos(error.pos[0])
    problems.push({ file, ...at, message: error.message.split('\n')[0] ?? error.message })
  }
  if (problems.length > 0) return { problems }

  /** Where a path is: the value's node, or with `key`, the key itself. Falls back to the parent. */
  const at = (path: readonly PathSegment[], options: { key?: string } = {}): Position => {
    for (let n = path.length; n >= 0; n--) {
      const node = doc.getIn(path.slice(0, n), true) as Node | undefined
      if (!node) continue
      if (n === path.length && options.key !== undefined && isMap(node)) {
        const pair = node.items.find((p) => isScalar(p.key) && p.key.value === options.key)
        if (pair && isPair(pair) && isScalar(pair.key)) return pos(pair.key.range?.[0])
      }
      return pos(node.range?.[0])
    }
    return { line: 1, col: 1 }
  }
  const problem = (path: readonly PathSegment[], message: string, key?: string) => {
    const where = formatPath(path, '')
    problems.push({
      file,
      ...at(path, key !== undefined ? { key } : {}),
      message: where ? `${where}: ${message}` : message,
    })
  }

  const raw = doc.toJS({ maxAliasCount: 100 }) as unknown
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    problem([], 'a scenario is a map with name and steps')
    return { problems }
  }
  // Top-level keys starting with x- are ignored, so they can hold YAML anchors (as in compose files).
  const value = Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).filter(([key]) => !key.startsWith('x-')),
  )
  const top = check(scenarioShape, value, [], problem, 'a scenario')

  const declaredDyes = top?.dyes ? Object.keys(top.dyes) : ['dye']
  const fixtures = checkFixtures(value.fixtures, problem, at)
  const fixtureIds = rawFixtureIds(value.fixtures).filter((id): id is string => id !== undefined)
  const steps = checkSteps(value.steps, 'steps', problem, at, Boolean(value.flow))
  const cleanup = checkSteps(value.cleanup, 'cleanup', problem, at, Boolean(value.flow))
  const assert = checkAssertions(value.assert, steps, problem, at)

  // Ids are trace ids and template names, so each is used once.
  const seen = new Map<string, string>()
  const claim = (id: string, path: readonly PathSegment[]) => {
    const previous = seen.get(id)
    if (previous) problem(path, `the id "${id}" is already used by ${previous}`)
    else seen.set(id, formatPath(path, ''))
  }
  rawFixtureIds(value.fixtures).forEach((id, i) => {
    if (id) claim(id, ['fixtures', i])
  })
  for (const s of steps) claim(s.id, ['steps', s.index])
  for (const s of cleanup) claim(s.id, ['cleanup', s.index])

  // References: fixtures to earlier fixtures, steps to earlier steps, cleanup to any step.
  const refs = {
    dyes: declaredDyes,
    fixtures: fixtureIds,
  }
  // A fixture may use earlier fixtures; its delete may also use its own data.
  const rawFixtures = Array.isArray(value.fixtures) ? (value.fixtures as unknown[]) : []
  const rawIds = rawFixtureIds(rawFixtures)
  rawFixtures.forEach((raw, i) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return
    const { delete: del, ...rest } = raw as Record<string, unknown>
    const earlier = rawIds.slice(0, i).filter((id): id is string => id !== undefined)
    const rules = {
      ...refs,
      steps: undefined,
      where: 'fixtures are created before any step runs',
    }
    checkReferences(rest, ['fixtures', i], problem, { ...rules, fixtures: earlier })
    if (del !== undefined) {
      const own = rawIds[i]
      checkReferences(del, ['fixtures', i, 'delete'], problem, {
        ...rules,
        fixtures: own ? [...earlier, own] : earlier,
      })
    }
  })
  steps.forEach((step, i) => {
    checkReferences(step.fields, ['steps', step.index], problem, {
      ...refs,
      steps: steps.slice(0, i).map((s) => s.id),
      later: steps.slice(i).map((s) => s.id),
      tap: step.kind === 'reach' || step.kind === 'never',
    })
  })
  cleanup.forEach((step, i) => {
    checkReferences(step.fields, ['cleanup', step.index], problem, {
      ...refs,
      steps: [...steps.map((s) => s.id), ...cleanup.slice(0, i).map((s) => s.id)],
      tap: step.kind === 'reach' || step.kind === 'never',
    })
  })

  problems.sort((a, b) => a.line - b.line || a.col - b.col)
  if (!top || problems.length > 0) return { problems }
  return {
    problems,
    scenario: {
      file,
      name: top.name,
      ...(top.description !== undefined ? { description: top.description } : {}),
      tags: top.tags ?? [],
      ...(top.environments ? { environments: top.environments } : {}),
      ...(top.flow ? { flow: top.flow } : {}),
      vars: top.vars ?? {},
      ...(top.dyes ? { dyes: top.dyes } : {}),
      ...(top.timeout !== undefined ? { timeout: top.timeout } : {}),
      ...(top.defaults?.within !== undefined ? { within: top.defaults.within } : {}),
      fixtures,
      steps,
      cleanup,
      assert,
    },
  }
}

function rawFixtureIds(value: unknown): (string | undefined)[] {
  if (!Array.isArray(value)) return []
  return value.map((f) =>
    f !== null && typeof f === 'object' && typeof (f as { id?: unknown }).id === 'string'
      ? (f as { id: string }).id
      : undefined,
  )
}

type Report = (path: readonly PathSegment[], message: string, key?: string) => void

/** Validates `value` with `schema`, reporting each issue at its own path. */
function check<T>(
  schema: z.ZodType<T>,
  value: unknown,
  path: readonly PathSegment[],
  problem: Report,
  noun = 'this',
): T | undefined {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  for (const issue of result.error.issues) {
    const full = [...path, ...(issue.path as PathSegment[])]
    if (issue.code === 'unrecognized_keys') {
      const allowed = allowedKeys(schema)
      for (const key of issue.keys) {
        problem(
          full,
          `unknown field "${key}"${allowed.length > 0 ? `; ${noun} takes ${allowed.join(', ')}` : ''}`,
          key,
        )
      }
      continue
    }
    problem(full, messageFor(issue, full, getPath(value, issue.path as PathSegment[])))
  }
  return undefined
}

function allowedKeys(schema: z.ZodType): string[] {
  const shape = (schema as unknown as { shape?: Record<string, unknown> }).shape
  return shape ? Object.keys(shape) : []
}

const DURATION_FIELDS = new Set([
  'within',
  'timeout',
  'interval',
  'delay',
  'sleep',
  'under',
  'warnOver',
])

function messageFor(
  issue: z.core.$ZodIssue,
  path: readonly PathSegment[],
  actual: unknown,
): string {
  const field = String(path.at(-1) ?? '')
  if (issue.code === 'invalid_type' && actual === undefined) return 'is required'
  if (DURATION_FIELDS.has(field)) return 'must be a duration like 500ms, 10s, 2m or 1m30s'
  if (field === 'count') return `must be a whole number of at least 1, or a single \${…}`
  if (field === 'readback' || field === 'cleanup') return 'must be true or false'
  if (field === 'equals') return 'must be a string or a number'
  if (field === 'key') return 'must be a string (S3) or a map of key attributes (DynamoDB)'
  return issue.message.replace(/^Invalid input: /, '')
}

function checkFixtures(
  value: unknown,
  problem: Report,
  at: (path: readonly PathSegment[]) => Position,
): FixtureSpec[] {
  if (!Array.isArray(value)) return []
  const out: FixtureSpec[] = []
  value.forEach((item, i) => {
    const path = ['fixtures', i]
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      problem(path, 'a fixture is a map with id, and use or create')
      return
    }
    const record = item as Record<string, unknown>
    if ('use' in record) {
      const fixture = check(useFixture, record, path, problem, 'a use fixture')
      if (fixture) out.push({ kind: 'use', ...fixture, at: at(path) })
      return
    }
    if (!('create' in record)) {
      problem(path, 'a fixture needs use (a TypeScript fixture) or create (an HTTP call)')
      return
    }
    const fixture = check(inlineFixture, record, path, problem, 'an inline fixture')
    if (!fixture) return
    const create = requestSpec(fixture.create, [...path, 'create'], problem)
    const del = fixture.delete
      ? requestSpec(fixture.delete, [...path, 'delete'], problem)
      : undefined
    if (!create) return
    out.push({
      kind: 'inline',
      id: fixture.id,
      create,
      ...(fixture.data ? { data: fixture.data } : {}),
      ...(del ? { delete: del } : {}),
      at: at(path),
    })
  })
  return out
}

/** `{ call: 'GET /x', api, … }` → a request, checking the request line. */
function requestSpec(
  value: { call: string } & Record<string, unknown>,
  path: readonly PathSegment[],
  problem: Report,
): RequestSpec | undefined {
  const line = parseRequestLine(value.call)
  if ('problem' in line) {
    problem([...path, 'call'], line.problem)
    return undefined
  }
  return {
    method: line.method,
    target: line.target,
    ...(typeof value.api === 'string' ? { api: value.api } : {}),
    ...(value.query ? { query: value.query as Record<string, unknown> } : {}),
    ...(value.headers ? { headers: value.headers as Record<string, string> } : {}),
    ...('body' in value ? { body: value.body } : {}),
    ...('expect' in value ? { expect: value.expect } : {}),
  }
}

/** `GET /skus/${fixtures.sku.id}` → method and target. `inventory.getSku` is reserved (spec §8.2). */
export function parseRequestLine(
  text: string,
): { method: string; target: string } | { problem: string } {
  const match = /^([A-Za-z]+)\s+(\S.*)$/.exec(text.trim())
  if (!match) {
    if (/^[A-Za-z_][\w-]*\.[A-Za-z_][\w-]*$/.test(text.trim())) {
      return {
        problem: `"${text}" looks like an OpenAPI operation call (<api>.<operationId>), which arrives in 0.2. Write the method and path for now, like GET /skus/{id}.`,
      }
    }
    return { problem: `"${text}" must be a method and a path or URL, like GET /skus/123` }
  }
  const method = (match[1] ?? '').toUpperCase()
  if (!METHODS.includes(method)) {
    return { problem: `"${match[1]}" isn't an HTTP method; use one of ${METHODS.join(', ')}` }
  }
  return { method, target: (match[2] ?? '').trim() }
}

function checkSteps(
  value: unknown,
  section: 'steps' | 'cleanup',
  problem: Report,
  at: (path: readonly PathSegment[]) => Position,
  hasFlow: boolean,
): StepSpec[] {
  if (!Array.isArray(value)) return []
  const out: StepSpec[] = []
  value.forEach((item, i) => {
    const path = [section, i]
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      problem(path, `a step is a map with one action: ${STEP_KINDS.join(', ')}`)
      return
    }
    const record = item as Record<string, unknown>
    const actions = STEP_KINDS.filter((kind) => kind in record)
    if (actions.length === 0) {
      problem(path, `a step needs one action: ${STEP_KINDS.join(', ')}`)
      return
    }
    if (actions.length > 1) {
      problem(path, `a step has one action, but this one has ${actions.join(' and ')}`)
      return
    }
    const kind = actions[0] as StepKind
    const step = check(STEP_SCHEMAS[kind] as z.ZodType, record, path, problem, `a ${kind} step`) as
      | Record<string, unknown>
      | undefined
    if (step) checkStepShape(kind, step, path, problem, hasFlow)
    // Kept even with problems, so ids and references are still checked; the scenario is invalid.
    const fields = step ?? record
    const id =
      typeof fields.id === 'string'
        ? fields.id
        : `${section === 'steps' ? 'step' : 'cleanup'}${i + 1}`
    out.push({
      kind,
      id,
      ...(typeof fields.name === 'string' ? { name: fields.name } : {}),
      section,
      index: i,
      fields,
      at: at(path),
    })
  })
  return out
}

/** What one schema per kind can't say: targets, request lines, and which fields fit which target. */
function checkStepShape(
  kind: StepKind,
  step: Record<string, unknown>,
  path: readonly PathSegment[],
  problem: Report,
  hasFlow: boolean,
): boolean {
  let failed = false
  const report: Report = (p, message, key) => {
    failed = true
    problem(p, message, key)
  }
  if (kind === 'put' || kind === 'reach' || kind === 'never') {
    const target = step[kind] as string
    let parsed: ReturnType<typeof parseTarget>
    try {
      parsed = parseTarget(target)
    } catch (error) {
      report([...path, kind], (error as Error).message)
      return false
    }
    if (!parsed) {
      if (!hasFlow) {
        report(
          [...path, kind],
          `"${target}" is a flow name, so the scenario needs flow: (or write a target like sns://${target})`,
        )
      }
      return !failed
    }
    const fields = kind === 'put' ? PUT_FIELDS : OBSERVE_FIELDS
    for (const [field, schemes] of Object.entries(fields)) {
      if (step[field] !== undefined && !schemes.includes(parsed.scheme)) {
        report(
          [...path, field],
          `${parsed.scheme}:// ${kind === 'put' ? 'puts' : 'checkpoints'} don't take ${field}`,
        )
      }
    }
    if (kind === 'put') checkPut(parsed, step, path, report)
    else checkObserve(parsed, step, path, report)
  }
  if (kind === 'call') {
    const line = parseRequestLine(step.call as string)
    if ('problem' in line) report([...path, 'call'], line.problem)
  }
  if (kind === 'eventually') checkEventually(step, path, report)
  return !failed
}

function checkPut(
  target: NonNullable<ReturnType<typeof parseTarget>>,
  step: Record<string, unknown>,
  path: readonly PathSegment[],
  problem: Report,
): void {
  if (target.scheme === 'logs') {
    problem([...path, 'put'], "a log group can't be a source: dye-test only reads logs")
    return
  }
  const payloads = ['body', 'item', 'file'].filter((field) => step[field] !== undefined)
  if (payloads.length > 1) {
    problem(path, `a put takes one of body, item or file, not ${payloads.join(' and ')}`)
  }
  if (payloads.length === 0) {
    problem(path, `a ${target.scheme} put needs ${target.scheme === 'dynamodb' ? 'item' : 'body'}`)
  }
  if (target.scheme === 's3' && !target.key) {
    problem([...path, 'put'], 'an S3 put needs a key in the target: s3://<bucket>/<key>')
  }
}

function checkObserve(
  target: NonNullable<ReturnType<typeof parseTarget>>,
  step: Record<string, unknown>,
  path: readonly PathSegment[],
  problem: Report,
): void {
  const action = 'reach' in step ? 'reach' : 'never'
  if (target.scheme === 'sqs') {
    problem(
      [...path, action],
      "an SQS queue can't be a checkpoint: reading it would take messages from the service that consumes it (spec §1.4, R3). Watch the next hop downstream instead",
    )
    return
  }
  if (target.scheme === 'eventbridge') {
    problem([...path, action], 'an EventBridge bus can only be a source for now')
    return
  }
  if ((target.scheme === 'sns' || target.scheme === 'kinesis') && step.correlate === undefined) {
    const service = target.scheme === 'sns' ? 'an SNS' : 'a Kinesis'
    problem(path, `${service} checkpoint needs correlate, the path to the dye, like $.body.orderId`)
  }
  if (target.scheme === 'dynamodb' && (step.key === undefined || typeof step.key !== 'object')) {
    problem(
      path,
      `a dynamodb:// checkpoint needs key, a map of the item key, like { orderId: "\${dye}" }`,
    )
  }
  if (target.scheme === 's3' && !target.key && typeof step.key !== 'string') {
    problem(path, 'an s3:// checkpoint needs a key: s3://<bucket>/<key>, or key:')
  }
}

function checkEventually(
  step: Record<string, unknown>,
  path: readonly PathSegment[],
  problem: Report,
): void {
  const value = step.eventually
  const callFields = ['api', 'query', 'headers', 'body'].filter((f) => step[f] !== undefined)
  if (typeof value === 'string') {
    const line = parseRequestLine(value)
    if ('problem' in line) problem([...path, 'eventually'], line.problem)
    if (step.expect === undefined) {
      problem(path, 'eventually needs expect: what the response should match, like { status: 200 }')
    }
    return
  }
  if (callFields.length > 0) {
    problem(
      [...path, callFields[0] as string],
      `${callFields.join(', ')} go${callFields.length === 1 ? 'es' : ''} inside the nested call, not beside it`,
    )
  }
  const nested = value as Record<string, unknown>
  const kinds = ['call', 'aws', 'run'].filter((k) => k in nested)
  if (kinds.length !== 1) {
    problem(
      [...path, 'eventually'],
      kinds.length === 0
        ? 'eventually repeats a request line, or one nested call, aws or run step'
        : `eventually repeats one step, but this has ${kinds.join(' and ')}`,
    )
    return
  }
  const kind = kinds[0]
  const schema = kind === 'call' ? nestedCall : kind === 'aws' ? nestedAws : nestedRun
  if (!check(schema as z.ZodType, nested, [...path, 'eventually'], problem, `a nested ${kind}`))
    return
  if (kind === 'call') {
    const line = parseRequestLine(nested.call as string)
    if ('problem' in line) problem([...path, 'eventually', 'call'], line.problem)
  }
  if (kind !== 'run' && step.expect === undefined) {
    problem(
      path,
      `eventually needs expect: what the ${kind === 'aws' ? 'output' : 'response'} should match`,
    )
  }
}

function checkAssertions(
  value: unknown,
  steps: readonly StepSpec[],
  problem: Report,
  at: (path: readonly PathSegment[]) => Position,
): LatencySpec[] {
  if (!Array.isArray(value)) return []
  const ids = [...new Set(steps.map((s) => s.id))]
  const out: LatencySpec[] = []
  value.forEach((item, i) => {
    const path = ['assert', i]
    const parsed = check(assertion, item, path, problem, 'an assertion')
    if (!parsed) return
    const { latency } = parsed
    for (const end of ['from', 'to'] as const) {
      if (!ids.includes(latency[end])) {
        problem(
          [...path, 'latency', end],
          `"${latency[end]}" isn't a step id. Steps: ${ids.join(', ') || 'none'}`,
        )
      }
    }
    out.push({
      from: latency.from,
      to: latency.to,
      ...(latency.under !== undefined ? { under: latency.under } : {}),
      ...(latency.warnOver !== undefined ? { warnOver: latency.warnOver } : {}),
      at: at(path),
    })
  })
  return out
}

interface ReferenceRules {
  dyes: readonly string[]
  fixtures: readonly string[]
  /** Steps that may be referenced; undefined when none may. */
  steps: readonly string[] | undefined
  /** Steps that come later, for a clearer message. */
  later?: readonly string[]
  /** Why steps can't be referenced here. */
  where?: string
  /** A reach or never step: its tap fields may only use run-start values. */
  tap?: boolean
}

/** Checks every template in a value against what exists at that point (spec §8.4). */
function checkReferences(
  value: unknown,
  path: readonly PathSegment[],
  problem: Report,
  rules: ReferenceRules,
): void {
  walkStrings(value, path, (text, at) => {
    let refs: Reference[]
    try {
      refs = referencesIn(text)
    } catch (error) {
      problem(at, (error as Error).message)
      return
    }
    const field = String(at[path.length] ?? '')
    for (const ref of refs) {
      const message = referenceProblem(ref, rules, rules.tap && TAP_IDENTITY_FIELDS.includes(field))
      if (message) problem(at, message)
    }
  })
}

function referenceProblem(
  ref: Reference,
  rules: ReferenceRules,
  tapField: boolean | undefined,
): string | undefined {
  const where = `\${${ref.text}}`
  const [first] = ref.path
  if (tapField && !RUN_START_ROOTS.includes(ref.root)) {
    return `${where}: a reach or never target, correlate, filter or decode can only use vars, env, environment, run, dye and dyes, so its tap can open before the first fixture`
  }
  switch (ref.root) {
    case 'dye':
      return ref.path.length > 0 ? `${where}: \${dye} is a string, with no fields` : undefined
    case 'dyes':
      if (typeof first !== 'string') return `${where}: name a dye, like \${dyes.order}`
      return rules.dyes.includes(first)
        ? undefined
        : `${where}: there's no dye "${first}". Dyes: ${rules.dyes.join(', ')}`
    case 'run':
      return ref.path.length === 1 && (first === 'id' || first === 'short')
        ? undefined
        : `${where}: use \${run.id} or \${run.short}`
    case 'environment':
      return ref.path.length === 1 && ['name', 'region', 'accountId'].includes(String(first))
        ? undefined
        : `${where}: use \${environment.name}, .region or .accountId`
    case 'env':
      return ref.path.length === 1 && typeof first === 'string'
        ? undefined
        : `${where}: name one environment variable, like \${env.API_TOKEN}`
    case 'vars':
      return typeof first === 'string' ? undefined : `${where}: name a var, like \${vars.stage}`
    case 'fixtures':
      if (typeof first !== 'string') return `${where}: name a fixture, like \${fixtures.sku.id}`
      if (!rules.fixtures.includes(first)) {
        return `${where}: there's no ${rules.steps === undefined ? 'earlier ' : ''}fixture "${first}"${rules.fixtures.length > 0 ? `. Fixtures: ${rules.fixtures.join(', ')}` : ''}`
      }
      return undefined
    case 'steps':
      if (rules.steps === undefined) return `${where}: ${rules.where ?? "steps can't be used here"}`
      if (typeof first !== 'string') return `${where}: name a step, like \${steps.send.meta}`
      if (rules.steps.includes(first)) return undefined
      if (rules.later?.includes(first)) {
        return `${where}: step "${first}" runs later, so its result doesn't exist yet`
      }
      return `${where}: there's no step "${first}"${rules.steps.length > 0 ? `. Earlier steps: ${rules.steps.join(', ')}` : ''}`
  }
}

function walkStrings(
  value: unknown,
  path: readonly PathSegment[],
  visit: (text: string, path: readonly PathSegment[]) => void,
): void {
  if (typeof value === 'string') {
    visit(value, path)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => {
      walkStrings(item, [...path, i], visit)
    })
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) walkStrings(item, [...path, key], visit)
  }
}
