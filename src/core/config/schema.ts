import { z } from 'zod'
import type { HttpClient } from '../../http/client'
import { DyeConfigError } from '../errors'
import type { Matcher } from '../match/matcher'
import type { EnvInfo, Vars } from '../ports'
import type { DyeSpec } from '../run/ids'
import { parseDuration } from '../time/duration'

/** What config functions receive (spec §4.2). */
export interface EnvContext {
  environment: EnvInfo
  vars: Vars
}

/** A value, or a function of the environment that returns it. */
export type EnvValue<T> = T | ((ctx: EnvContext) => T)

/** What a readiness `check` function receives (spec §4.5). */
export interface ReadyContext extends EnvContext {
  api: Record<string, HttpClient>
  http: HttpClient
  /** For generated API clients (spec §7.9). */
  fetch: typeof fetch
}

const isFunction = (value: unknown) => typeof value === 'function'

const duration = z.union([
  z.number().nonnegative(),
  z.string().refine(
    (value) => {
      try {
        parseDuration(value)
        return true
      } catch {
        return false
      }
    },
    { message: 'must be a duration like 500ms, 10s, 2m, 1h or 1m30s' },
  ),
])

const accountId = z.string().regex(/^\d{12}$/, 'must be a 12-digit AWS account id')

const envValue = <T extends z.ZodType>(schema: T) =>
  z.union([
    schema,
    z.custom<(ctx: EnvContext) => z.output<T>>(isFunction, 'must be a value or a function'),
  ])

const dyeSpec = z.union([
  z
    .object({
      format: z.enum(['dye', 'uuid', 'uuidv7', 'ulid', 'numeric']).optional(),
      digits: z.number().int().min(6).max(30).optional(),
    })
    .strict(),
  z.custom<() => string>(isFunction),
])

const readyBase = {
  name: z.string().min(1),
  within: duration.optional(),
  interval: duration.optional(),
}

const readyCheck = z.union([
  z
    .object({
      ...readyBase,
      call: z.string().regex(/^[A-Za-z]+ \S+$/, 'must look like "GET /version"'),
      api: z.string().optional(),
      headers: z.record(z.string(), z.string()).optional(),
      expect: z.custom<Matcher>(() => true),
    })
    .strict(),
  z
    .object({
      ...readyBase,
      check: z.custom<(ctx: ReadyContext) => Promise<void> | void>(
        isFunction,
        'must be a function',
      ),
    })
    .strict(),
])

const environment = z
  .object({
    region: z.string().min(1),
    accountId: accountId.optional(),
    role: z.string().min(1).optional(),
    profile: z.string().min(1).optional(),
    localstack: z
      .union([
        z.boolean(),
        z.object({ endpoint: z.url().optional(), accountId: accountId.optional() }).strict(),
      ])
      .optional(),
    endpoint: z.url().optional(),
    vars: z.record(z.string(), z.unknown()).optional(),
    ready: z.array(readyCheck).optional(),
    // Off by default: dye-test creates nothing here unless allowed (spec §1.4 R9, §9.3).
    createTaps: z.boolean().optional(),
  })
  .strict()

const api = z
  .object({
    baseUrl: envValue(z.string().min(1)),
    headers: z
      .union([
        z.record(z.string(), z.string()),
        z.custom<(ctx: EnvContext) => Record<string, string> | Promise<Record<string, string>>>(
          isFunction,
        ),
      ])
      .optional(),
    sigv4: z
      .union([
        z.boolean(),
        z.object({ service: z.string().optional(), region: z.string().optional() }).strict(),
      ])
      .optional(),
    timeout: duration.optional(),
  })
  .strict()

export const configSchema = z
  .object({
    environments: z.record(
      z.string().regex(/^[A-Za-z0-9][\w-]*$/, 'must be letters, digits, - or _'),
      environment,
    ),
    defaultEnvironment: z.string().optional(),
    allowedAccounts: z.array(accountId),
    apis: z.record(z.string(), api).optional(),
    flows: z.array(z.string()).optional(),
    fixtures: z.array(z.string()).optional(),
    scenarios: z.array(z.string()).optional(),
    dye: dyeSpec.optional(),
    defaults: z
      .object({
        within: duration.optional(),
        interval: duration.optional(),
        timeout: duration.optional(),
        cleanupTimeout: duration.optional(),
      })
      .strict()
      .optional(),
    taps: z
      .object({
        warmup: duration.optional(),
        maxIdle: duration.optional(),
        kinesisPollInterval: duration.optional(),
        logsPollInterval: duration.optional(),
      })
      .strict()
      .optional(),
    ledger: z
      .object({
        s3: z.object({ bucket: z.string(), prefix: z.string().optional() }).strict().optional(),
      })
      .strict()
      .optional(),
    sweep: z
      .object({ auto: z.enum(['taps', 'all', 'off']).optional(), maxAge: duration.optional() })
      .strict()
      .optional(),
    cleanupFailures: z.enum(['warn', 'fail']).optional(),
    marker: z.boolean().optional(),
    report: z
      .object({ dir: z.string().optional(), payloads: z.enum(['matched', 'none']).optional() })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((config, ctx) => {
    const names = Object.keys(config.environments)
    if (names.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['environments'],
        message: 'needs at least one environment',
      })
    }
    for (const [name, env] of Object.entries(config.environments)) {
      const path = ['environments', name]
      if (env.localstack && env.endpoint) {
        ctx.addIssue({
          code: 'custom',
          path,
          message: 'set either localstack or endpoint, not both',
        })
      }
      const realAws = !env.localstack && !env.endpoint
      if (realAws && !env.accountId) {
        ctx.addIssue({
          code: 'custom',
          path: [...path, 'accountId'],
          message: 'is required for a real AWS environment',
        })
      }
      if (realAws && env.accountId && !config.allowedAccounts.includes(env.accountId)) {
        ctx.addIssue({
          code: 'custom',
          path: [...path, 'accountId'],
          message: `${env.accountId} must also be listed in allowedAccounts`,
        })
      }
    }
    if (config.defaultEnvironment && !names.includes(config.defaultEnvironment)) {
      ctx.addIssue({
        code: 'custom',
        path: ['defaultEnvironment'],
        message: `"${config.defaultEnvironment}" isn't one of the environments (${names.join(', ')})`,
      })
    }
  })

/** The config as written in `dye.config.ts`. */
export type DyeConfig = z.input<typeof configSchema>
export type EnvironmentConfig = z.input<typeof environment>
export type ApiConfig = z.input<typeof api>
export type ReadyCheck = z.input<typeof readyCheck>

/** Typed helper for `dye.config.ts`. Returns its argument unchanged. */
export function defineConfig(config: DyeConfig): DyeConfig {
  return config
}

/** Validates a loaded config, turning problems into one readable DyeConfigError. */
export function parseConfig(value: unknown, file: string): DyeConfig {
  const result = configSchema.safeParse(value)
  if (result.success) return value as DyeConfig
  throw new DyeConfigError(`${file} isn't valid:\n${formatIssues(result.error)}`)
}

export function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const where = issue.path.map(String).join('.') || '(top level)'
      return `  - ${where}: ${issue.message}`
    })
    .join('\n')
}

// Kept so a DyeSpec in config and in RunOptions stay the same type.
export type { DyeSpec }
