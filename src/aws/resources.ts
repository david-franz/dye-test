import type { AdapterContext } from '../core/adapters'
import { type Arn, parseArn } from '../core/arn'
import { DyeConfigError, DyeError } from '../core/errors'

/**
 * Checks an ARN a user gave for `service` (spec §4.4, §5.3): it must be one, its account must be
 * allowed, and it must be in the environment's region, since each environment uses one region.
 */
export function checkedArn(ctx: AdapterContext, arn: string, service: string): Arn {
  const parsed = parseArn(arn)
  if (!parsed || parsed.service !== service) {
    throw new DyeConfigError(`"${arn}" isn't ${service === 's3' ? 'an' : 'a'} ${service} ARN.`)
  }
  ctx.guard.assertArn(arn)
  if (parsed.region && parsed.region !== ctx.environment.region) {
    throw new DyeConfigError(
      `${arn} is in region ${parsed.region}, but environment "${ctx.environment.name}" uses ${ctx.environment.region}. dye-test uses one region per environment.`,
    )
  }
  return parsed
}

/** An ARN in the session's partition, region and account. */
export function arnFor(ctx: AdapterContext, service: string, resource: string): string {
  return `arn:${ctx.partition}:${service}:${ctx.environment.region}:${ctx.account}:${resource}`
}

interface SdkError {
  name?: string
  message?: string
  $metadata?: { httpStatusCode?: number }
}

/**
 * Turns an SDK error into one that names what dye-test was doing (spec §7.10). Access denied and
 * not-found errors become DyeConfigErrors, keeping the SDK error as the cause. Others pass through.
 */
export function explainAwsError(
  error: unknown,
  what: { action: string; resource: string },
): unknown {
  if (error instanceof DyeError) return error
  const err = (error ?? {}) as SdkError
  const name = err.name ?? ''
  const detail = err.message ? `: ${err.message}` : ''
  if (
    /AccessDenied|AuthorizationError|UnauthorizedOperation|Forbidden/i.test(name) ||
    err.$metadata?.httpStatusCode === 403
  ) {
    return new DyeConfigError(`${what.action} was denied on ${what.resource}${detail}`, {
      hint: 'The role running the tests needs this permission (spec §16.1).',
      cause: error,
    })
  }
  if (/NotFound|NonExistent|DoesNotExist|NoSuchBucket/i.test(name)) {
    return new DyeConfigError(`${what.resource} doesn't exist (${what.action}${detail}).`, {
      cause: error,
    })
  }
  // For example a DynamoDB key with the wrong attributes: retrying won't help.
  if (/ValidationException|InvalidParameter/i.test(name)) {
    return new DyeConfigError(`${what.action} on ${what.resource} was rejected${detail}`, {
      cause: error,
    })
  }
  return error
}

/** Checks a factory's name argument, for JavaScript callers. */
export function checkRefName(factory: string, name: unknown): void {
  if (typeof name === 'function') return
  if (typeof name !== 'string' || name === '') {
    throw new DyeConfigError(`${factory} needs a name, an ARN, or a function that returns one.`)
  }
}
