import { DyeGuardError } from './errors'

/** The parts of an ARN: `arn:<partition>:<service>:<region>:<account>:<resource>`. */
export interface Arn {
  partition: string
  service: string
  region: string
  /** Empty for services whose ARNs carry no account, such as S3 buckets. */
  account: string
  resource: string
}

export function isArn(value: string): boolean {
  return value.startsWith('arn:')
}

/** Splits an ARN into its parts, or returns undefined if it isn't one. */
export function parseArn(value: string): Arn | undefined {
  const parts = value.split(':')
  if (parts[0] !== 'arn' || parts.length < 6) return undefined
  const [, partition = '', service = '', region = '', account = ''] = parts
  if (!partition || !service) return undefined
  return { partition, service, region, account, resource: parts.slice(5).join(':') }
}

/** The partition of an identity ARN: `aws`, `aws-cn`, `aws-us-gov`. Defaults to `aws`. */
export function partitionOf(arn: string): string {
  return parseArn(arn)?.partition ?? 'aws'
}

/**
 * Checks that an ARN belongs to an allowed account (spec §5.3, hard rule R2). ARNs without an
 * account (S3 buckets) pass; S3 calls are pinned to the account by `ExpectedBucketOwner` instead.
 */
export function assertArnAllowed(arn: string, allowedAccounts: readonly string[]): void {
  const parsed = parseArn(arn)
  if (!parsed) throw new DyeGuardError(`"${arn}" isn't an ARN.`)
  if (parsed.account && !allowedAccounts.includes(parsed.account)) {
    throw new DyeGuardError(
      `${arn} is in account ${parsed.account}, which isn't in allowedAccounts.`,
    )
  }
}
