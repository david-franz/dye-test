import { createRequire } from 'node:module'
import { join } from 'node:path'
import { DyeConfigError, DyeGuardError } from '../core/errors'

/**
 * YAML's `aws` escape hatch (spec §8.2): any AWS SDK v3 command, with the run's credentials. The
 * user's own step, so dye-test's allowlists don't apply, but every ARN in its input goes through
 * the account guard first (spec §1.4).
 */

export interface AwsAction {
  /** The SDK client's package name without `@aws-sdk/client-`: `dynamodb`, `eventbridge`. */
  service: string
  /** Without the `Command` suffix: `GetItem`. */
  command: string
  input?: Record<string, unknown>
}

export interface AwsStepContext {
  awsConfig: Readonly<Record<string, unknown>>
  assertArn(arn: string): void
  /** Where the user's packages are, to find clients dye-test doesn't bundle. */
  projectRoot: string
  signal?: AbortSignal
}

interface SdkModule {
  [name: string]: unknown
}

interface SdkClient {
  send(command: unknown, options?: { abortSignal?: AbortSignal }): Promise<Record<string, unknown>>
  destroy(): void
}

/** Sends the command and returns `{ output }`, without the SDK's `$metadata`. */
export async function runAwsAction(
  ctx: AwsStepContext,
  action: AwsAction,
): Promise<{ output: Record<string, unknown> }> {
  for (const arn of arnsIn(action.input)) {
    try {
      ctx.assertArn(arn)
    } catch (error) {
      throw new DyeGuardError(
        `The aws step's input names ${arn}, which the account guard refuses: ${(error as Error).message}`,
        { cause: error },
      )
    }
  }
  const sdk = await loadClientModule(action.service, ctx.projectRoot)
  const clientName = Object.keys(sdk).find(
    (name) => name.endsWith('Client') && !name.startsWith('__') && typeof sdk[name] === 'function',
  )
  const command = action.command.replace(/Command$/, '')
  const Command = sdk[`${command}Command`] as (new (input: unknown) => unknown) | undefined
  if (!clientName || typeof Command !== 'function') {
    throw new DyeConfigError(
      `@aws-sdk/client-${action.service} has no command ${command}${clientName ? '' : ', nor a client'}. Commands are named without the Command suffix, like GetItem.`,
    )
  }
  const Client = sdk[clientName] as new (config: Record<string, unknown>) => SdkClient
  const client = new Client({ ...ctx.awsConfig })
  try {
    const { $metadata: _metadata, ...output } = await client.send(
      new Command(action.input ?? {}),
      ctx.signal ? { abortSignal: ctx.signal } : {},
    )
    return { output }
  } finally {
    client.destroy()
  }
}

/** The client package: from the user's project first, then the ones dye-test depends on. */
async function loadClientModule(service: string, projectRoot: string): Promise<SdkModule> {
  if (!/^[a-z0-9-]+$/.test(service)) {
    throw new DyeConfigError(
      `The aws step's service "${service}" should be an SDK client name, like dynamodb or eventbridge.`,
    )
  }
  const name = `@aws-sdk/client-${service}`
  try {
    return createRequire(join(projectRoot, 'package.json'))(name) as SdkModule
  } catch {
    // Not in the user's project: try dye-test's own dependencies.
  }
  try {
    return (await import(name)) as SdkModule
  } catch {
    throw new DyeConfigError(
      `The aws step for ${service} needs ${name}. Install it: npm install --save-dev ${name}`,
    )
  }
}

/** Every string in an input that looks like an ARN. */
export function arnsIn(value: unknown): string[] {
  if (typeof value === 'string') return value.startsWith('arn:') ? [value] : []
  if (Array.isArray(value)) return value.flatMap(arnsIn)
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(arnsIn)
  return []
}
