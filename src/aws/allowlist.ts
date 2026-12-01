import { DyeGuardError } from '../core/errors'

export type Service = 'sts' | 'kinesis' | 'sqs' | 'sns' | 's3' | 'dynamodb'

/** Checks a command's input. Returns why the call would break a hard rule, or undefined. */
export type InputRule = (input: Readonly<Record<string, unknown>>) => string | undefined

/** The commands a client may send: `true`, or a rule its input must pass. */
export type Allowlist = Readonly<Record<string, true | InputRule>>

/**
 * What dye-test's own clients may send, per service (spec §1.4). Anything else throws before a
 * request is built. Each list is the union of what that service's adapters need, so it only grows
 * when an adapter does.
 */
export const ALLOWLISTS: Readonly<Record<Service, Allowlist>> = {
  // R1: the account guard's identity check is the only STS call.
  sts: { GetCallerIdentity: true },
  // Puts, plus readback of the record just written (spec §7.3).
  kinesis: { PutRecord: true, GetShardIterator: true, GetRecords: true },
  // Sources only. Never receive from, purge or reconfigure a queue (R3); taps in M3 add receive
  // and delete for dye-test's own queues, guarded by ownQueue.
  sqs: { GetQueueUrl: true, SendMessage: true },
  sns: { Publish: true },
  // Puts, lookups and deletes of exactly what was written (R6). Never bucket configuration (R4).
  s3: { PutObject: true, HeadObject: true, GetObject: true, DeleteObject: true },
  dynamodb: { DescribeTable: true, PutItem: true, GetItem: true, DeleteItem: true },
}

/** R3 and R5: the queue must be one dye-test created, named `dyetest-*`. */
export const ownQueue: InputRule = (input) => {
  const url = typeof input.QueueUrl === 'string' ? input.QueueUrl : ''
  const name = url.split('/').at(-1) ?? ''
  return name.startsWith('dyetest-')
    ? undefined
    : `${name || 'the queue'} isn't a dye-test queue (dyetest-*)`
}

/** Throws a DyeGuardError unless `command` is allowed for `service` with this input. */
export function checkCommand(
  service: Service,
  command: string,
  input: Readonly<Record<string, unknown>>,
  allowlist: Allowlist = ALLOWLISTS[service],
): void {
  const rule = Object.hasOwn(allowlist, command) ? allowlist[command] : undefined
  if (rule === undefined) {
    throw new DyeGuardError(
      `dye-test blocked ${service}:${command}: its ${service} client only sends ${Object.keys(allowlist).join(', ')} (hard rules, spec §1.4).`,
    )
  }
  if (rule !== true) {
    const problem = rule(input)
    if (problem) {
      throw new DyeGuardError(
        `dye-test blocked ${service}:${command}: ${problem} (hard rules, spec §1.4).`,
      )
    }
  }
}
