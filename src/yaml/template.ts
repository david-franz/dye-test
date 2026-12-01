import { DyeConfigError } from '../core/errors'
import { formatPath, type PathSegment, parsePath } from '../core/match/path'

/**
 * `${…}` templates in scenario strings (spec §8.4). A template is parsed once into literal parts and
 * references. A string that is exactly one reference keeps the value's type; anything else is
 * joined into a string. `$${` is a literal `${`. There are no operators or expressions.
 */

export const ROOTS = [
  'dye',
  'dyes',
  'run',
  'fixtures',
  'steps',
  'vars',
  'env',
  'environment',
] as const
export type Root = (typeof ROOTS)[number]

/** What a reference can name before the run starts, so a tap target can use it (spec §8.2). */
export const RUN_START_ROOTS: readonly Root[] = ['dye', 'dyes', 'run', 'vars', 'env', 'environment']

export interface Reference {
  /** The text between `${` and `}`, trimmed. */
  text: string
  root: Root
  /** The segments after the root: `steps.send.meta.messageId` → `['send', 'meta', 'messageId']`. */
  path: readonly PathSegment[]
}

export type Part = string | Reference

export interface Template {
  parts: readonly Part[]
  /** True when the whole string is one reference, which keeps the value's type. */
  single: boolean
}

const cache = new Map<string, Template | DyeConfigError>()

/** Parses a string's templates. Throws a DyeConfigError on a malformed `${…}`. */
export function parseTemplate(text: string): Template {
  const cached = cache.get(text)
  if (cached instanceof DyeConfigError) throw cached
  if (cached) return cached
  try {
    const template = parse(text)
    cache.set(text, template)
    return template
  } catch (error) {
    if (error instanceof DyeConfigError) cache.set(text, error)
    throw error
  }
}

/** True when `text` has a `${…}` in it (an escaped `$${` doesn't count). */
export function hasTemplate(text: string): boolean {
  return parseTemplate(text).parts.some((part) => typeof part !== 'string')
}

function parse(text: string): Template {
  const parts: Part[] = []
  let literal = ''
  let i = 0
  while (i < text.length) {
    if (text.startsWith('$${', i)) {
      literal += '${'
      i += 3
      continue
    }
    if (text.startsWith('${', i)) {
      const close = text.indexOf('}', i + 2)
      if (close === -1) {
        throw new DyeConfigError(`"${text}" has a "\${" without a closing "}".`)
      }
      if (literal) parts.push(literal)
      literal = ''
      parts.push(reference(text.slice(i + 2, close).trim(), text))
      i = close + 1
      continue
    }
    literal += text[i]
    i++
  }
  if (literal) parts.push(literal)
  return { parts, single: parts.length === 1 && typeof parts[0] !== 'string' }
}

function reference(inner: string, whole: string): Reference {
  if (inner === '') throw new DyeConfigError(`"${whole}" has an empty "\${}".`)
  let segments: PathSegment[]
  try {
    segments = parsePath(`$.${inner}`)
  } catch {
    throw new DyeConfigError(
      `"\${${inner}}" isn't a reference. Write a name and fields, like \${vars.stage} or \${steps.send.meta.messageId}.`,
    )
  }
  const [root, ...path] = segments
  if (typeof root !== 'string' || !(ROOTS as readonly string[]).includes(root)) {
    throw new DyeConfigError(
      `"\${${inner}}" starts with "${String(root)}", which isn't something a scenario can refer to. Use one of: ${ROOTS.join(', ')}.`,
    )
  }
  return { text: inner, root: root as Root, path }
}

/** Every reference in a value: strings, and strings nested in objects and arrays. */
export function referencesIn(value: unknown): Reference[] {
  if (typeof value === 'string') {
    return parseTemplate(value).parts.filter((part): part is Reference => typeof part !== 'string')
  }
  if (Array.isArray(value)) return value.flatMap(referencesIn)
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(referencesIn)
  return []
}

/** What templates are evaluated against (spec §8.4). */
export interface Scope {
  dye: string
  dyes: Readonly<Record<string, string>>
  run: { id: string; short: string }
  fixtures: Readonly<Record<string, unknown>>
  steps: Readonly<Record<string, unknown>>
  vars: Readonly<Record<string, unknown>>
  env: Readonly<Record<string, string | undefined>>
  environment: { name: string; region: string; accountId: string }
}

/** Evaluates every template in a value, keeping its shape. Values without templates come back as is. */
export function interpolate<T = unknown>(value: T, scope: Scope): T {
  if (typeof value === 'string') return evaluate(parseTemplate(value), scope) as T
  if (Array.isArray(value)) return value.map((item) => interpolate(item, scope)) as T
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) out[key] = interpolate(item, scope)
    return out as T
  }
  return value
}

/** Evaluates one string's template. */
export function interpolateString(text: string, scope: Scope): string {
  const value = evaluate(parseTemplate(text), scope)
  return typeof value === 'string' ? value : stringify(value)
}

function evaluate(template: Template, scope: Scope): unknown {
  if (template.parts.length === 0) return ''
  if (template.single) return resolve(template.parts[0] as Reference, scope)
  return template.parts
    .map((part) => (typeof part === 'string' ? part : stringify(resolve(part, scope))))
    .join('')
}

function stringify(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined) return ''
  if (typeof value === 'object' && value !== null) return JSON.stringify(value)
  return String(value)
}

/** Looks a reference up, failing with the fields that do exist when it isn't there. */
export function resolve(ref: Reference, scope: Scope): unknown {
  const where = `\${${ref.text}}`
  if (ref.root === 'env') {
    const [name, ...rest] = ref.path
    if (typeof name !== 'string' || rest.length > 0) {
      throw new DyeConfigError(`${where}: name one environment variable, like \${env.API_TOKEN}.`)
    }
    const value = scope.env[name]
    if (value === undefined) throw new DyeConfigError(`${where}: ${name} isn't set.`)
    return value
  }
  let current: unknown = scope[ref.root]
  if (ref.root === 'dye' && ref.path.length > 0) {
    throw new DyeConfigError(`${where}: \${dye} is a string, with no fields.`)
  }
  for (let i = 0; i < ref.path.length; i++) {
    const segment = ref.path[i] as PathSegment
    const done = [ref.root, ...ref.path.slice(0, i)]
    const container = current
    if (typeof segment === 'number') {
      current = Array.isArray(container) ? container[segment] : undefined
      if (current === undefined) {
        const length = Array.isArray(container) ? container.length : undefined
        throw new DyeConfigError(
          `${where}: ${formatPath(done, '')} ${length === undefined ? "isn't a list" : `has ${length} item${length === 1 ? '' : 's'}`}, so it has no [${segment}].`,
        )
      }
      continue
    }
    if (container === null || typeof container !== 'object' || Array.isArray(container)) {
      throw new DyeConfigError(
        `${where}: ${formatPath(done, '')} is ${describe(container)}, so it has no field "${segment}".`,
      )
    }
    if (!Object.hasOwn(container, segment)) {
      const fields = Object.keys(container)
      const what =
        ref.root === 'steps' && i === 0
          ? `no step "${segment}" has run`
          : ref.root === 'fixtures' && i === 0
            ? `no fixture "${segment}" was created`
            : `${formatPath(done, '')} has no field "${segment}"`
      throw new DyeConfigError(
        `${where}: ${what}. ${fields.length > 0 ? `It has: ${fields.join(', ')}.` : 'It has none.'}`,
      )
    }
    current = (container as Record<string, unknown>)[segment]
  }
  return current
}

function describe(value: unknown): string {
  if (value === undefined) return 'missing'
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'a list'
  return typeof value === 'string' ? `the string ${JSON.stringify(value)}` : `${typeof value}`
}
