import { z } from 'zod'
import { parseDuration } from '../core/time/duration'

/**
 * The scenario format (spec §8). One schema per step kind, so the loader can name the step's action
 * and report precise problems; their union is what the JSON Schema shows editors.
 */

/** A `${…}` string standing in for a typed value, e.g. `count: ${vars.n}`. */
const templated = z.string().regex(/^\$\{[^}]+\}$/, `must be a value, or a single \${…}`)

export const duration = z.union([
  z.number().nonnegative(),
  z.string().refine(
    (value) => {
      if (/^\$\{[^}]+\}$/.test(value)) return true
      try {
        parseDuration(value)
        return true
      } catch {
        return false
      }
    },
    { message: 'must be a duration like 500ms, 10s, 2m or 1m30s' },
  ),
])

const int = (min: number) => z.union([z.number().int().min(min), templated])
const bool = z.union([z.boolean(), templated])
const strings = z.record(z.string(), z.string())
/** A step id: usable in `${steps.<id>}` and as the trace id. */
const id = z
  .string()
  .regex(/^[A-Za-z_][\w-]*$/, 'must be letters, digits, - or _, starting with a letter')
const decode = z.enum(['auto', 'json', 'text', 'gzip-json', 'base64'])
const path = z.string().regex(/^\$/, 'must be a path starting with $, like $.body.orderId')

/** `METHOD url-or-path`, e.g. `GET /skus/${fixtures.sku.id}`. */
export const requestLine = z.string().min(1)

const common = {
  id: id.optional(),
  name: z.string().min(1).optional(),
  within: duration.optional(),
}

const callFields = {
  api: z.string().min(1).optional(),
  query: z.record(z.string(), z.unknown()).optional(),
  headers: strings.optional(),
  body: z.unknown().optional(),
}

export const awsAction = z
  .object({
    service: z.string().min(1),
    command: z.string().min(1),
    input: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()

const putStep = z
  .object({
    ...common,
    put: z.string().min(1),
    body: z.unknown().optional(),
    item: z.record(z.string(), z.unknown()).optional(),
    file: z.string().min(1).optional(),
    partitionKey: z.string().optional(),
    explicitHashKey: z.string().optional(),
    readback: bool.optional(),
    attributes: strings.optional(),
    subject: z.string().optional(),
    groupId: z.string().optional(),
    dedupId: z.string().optional(),
    delay: duration.optional(),
    contentType: z.string().optional(),
    metadata: strings.optional(),
    cleanup: bool.optional(),
    source: z.string().min(1).optional(),
    detailType: z.string().min(1).optional(),
    resources: z.array(z.string().min(1)).optional(),
  })
  .strict()

const observeFields = {
  // `contains`: the dye anywhere in the message, for log lines (spec §7.5).
  correlate: z.union([path, z.literal('contains')]).optional(),
  equals: z.union([z.string(), z.number()]).optional(),
  match: z.unknown().optional(),
  key: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  partitionKey: z.string().optional(),
  decode: decode.optional(),
  filter: z.enum(['none', 'dye-prefix']).optional(),
  interval: duration.optional(),
  timestampFrom: path.optional(),
  // SNS, SQS, EventBridge: the log groups to watch it through, instead of the ones found.
  logs: z.union([z.string().min(1), z.array(z.string().min(1))]).optional(),
}

const reachStep = z
  .object({ ...common, reach: z.string().min(1), ...observeFields, count: int(1).optional() })
  .strict()

const neverStep = z
  .object({ ...common, never: z.string().min(1), ...observeFields, within: duration })
  .strict()

const callStep = z
  .object({ ...common, call: requestLine, ...callFields, expect: z.unknown().optional() })
  .strict()

const awsStep = z.object({ ...common, aws: awsAction, expect: z.unknown().optional() }).strict()

const runStep = z
  .object({ ...common, run: z.string().min(1), with: z.unknown().optional() })
  .strict()

const sleepStep = z.object({ id: id.optional(), name: common.name, sleep: duration }).strict()

/** What `eventually` repeats when it isn't the `METHOD path` shorthand (spec §8.2). */
export const nestedCall = z.object({ call: requestLine, ...callFields }).strict()
export const nestedAws = z.object({ aws: awsAction }).strict()
export const nestedRun = z.object({ run: z.string().min(1), with: z.unknown().optional() }).strict()

const eventuallyStep = z
  .object({
    ...common,
    eventually: z.union([requestLine, nestedCall, nestedAws, nestedRun]),
    ...callFields,
    expect: z.unknown().optional(),
    interval: duration.optional(),
  })
  .strict()

export const STEP_SCHEMAS = {
  put: putStep,
  reach: reachStep,
  never: neverStep,
  eventually: eventuallyStep,
  call: callStep,
  aws: awsStep,
  run: runStep,
  sleep: sleepStep,
} as const
export type StepKind = keyof typeof STEP_SCHEMAS
export const STEP_KINDS = Object.keys(STEP_SCHEMAS) as StepKind[]

export const useFixture = z
  .object({ id, use: z.string().min(1), with: z.unknown().optional() })
  .strict()

export const fixtureCall = z
  .object({ call: requestLine, ...callFields, expect: z.unknown().optional() })
  .strict()

export const inlineFixture = z
  .object({
    id,
    create: fixtureCall,
    data: z.record(z.string(), path).optional(),
    delete: fixtureCall.omit({ expect: true }).optional(),
  })
  .strict()

export const latency = z
  .object({
    from: id,
    to: id,
    under: duration.optional(),
    warnOver: duration.optional(),
  })
  .strict()
  .refine((value) => value.under !== undefined || value.warnOver !== undefined, {
    message: 'needs under (fails the scenario) or warnOver (warns only)',
  })

export const assertion = z.object({ latency }).strict()

const dyeSpec = z
  .object({
    format: z.enum(['dye', 'uuid', 'uuidv7', 'ulid', 'numeric']).optional(),
    digits: z.number().int().min(6).max(30).optional(),
  })
  .strict()

/** The file's top level, with steps, fixtures and assertions left to their own schemas. */
export const scenarioShape = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    tags: z.array(z.string().min(1)).optional(),
    environments: z.array(z.string().min(1)).min(1).optional(),
    flow: z.string().min(1).optional(),
    vars: z.record(z.string(), z.unknown()).optional(),
    dyes: z.record(z.string().regex(/^[A-Za-z_][\w-]*$/), dyeSpec).optional(),
    timeout: duration.optional(),
    defaults: z.object({ within: duration.optional() }).strict().optional(),
    fixtures: z.array(z.unknown()).optional(),
    steps: z.array(z.unknown()).min(1, 'needs at least one step'),
    cleanup: z.array(z.unknown()).optional(),
    assert: z.array(z.unknown()).optional(),
  })
  .strict()

/** The whole file as one schema, for editors (spec §8.6). */
export const scenarioSchema = scenarioShape.extend({
  fixtures: z.array(z.union([useFixture, inlineFixture])).optional(),
  steps: z.array(z.union(Object.values(STEP_SCHEMAS))).min(1),
  cleanup: z.array(z.union(Object.values(STEP_SCHEMAS))).optional(),
  assert: z.array(assertion).optional(),
})

/** The JSON Schema shipped as `dye-test/schema/scenario.json`. Draft-07 suits yaml-language-server. */
export function scenarioJsonSchema(): Record<string, unknown> {
  const schema = z.toJSONSchema(scenarioSchema, { target: 'draft-7', io: 'input' }) as Record<
    string,
    unknown
  >
  return {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: 'dye-test scenario',
    description: 'A dye-test YAML scenario (*.dye.yaml). See docs/SPEC.md §8.',
    ...Object.fromEntries(Object.entries(schema).filter(([key]) => key !== '$schema')),
  }
}
