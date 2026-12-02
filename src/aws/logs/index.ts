import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs'
import {
  type AdapterContext,
  type CheckpointOptions,
  type CheckpointRef,
  defineRef,
  type RefName,
  type ServiceAdapter,
} from '../../core/adapters'
import { isArn } from '../../core/arn'
import { CONTAINS } from '../../core/taps/buffer'
import { clientFor } from '../clients'
import { arnFor, checkedArn, checkRefName } from '../resources'
import { logsTapAdapter } from './tap'

/** `log-group:/aws/lambda/x:*` → `/aws/lambda/x`. */
function groupName(resource: string): string {
  return resource.replace(/^log-group:/, '').replace(/:\*$/, '')
}

/** A CloudWatch Logs log group, by name (`/aws/lambda/reserve-stock`) or ARN (spec §4.4). */
export const logsAdapter: ServiceAdapter = {
  service: 'logs',
  scheme: 'logs',

  async resolve(ctx, name) {
    if (isArn(name)) {
      const arn = checkedArn(ctx, name, 'logs')
      const group = groupName(arn.resource)
      const bare = `arn:${arn.partition}:logs:${arn.region}:${arn.account}:log-group:${group}`
      return {
        service: 'logs',
        name: group,
        // FilterLogEvents takes a name, or an ARN without the trailing `:*`.
        target: arn.account === ctx.account ? group : bare,
        arn: bare,
        account: arn.account,
        region: arn.region,
        fifo: false,
      }
    }
    return {
      service: 'logs',
      name,
      target: name,
      arn: arnFor(ctx, 'logs', `log-group:${name}`),
      account: ctx.account,
      region: ctx.environment.region,
      fifo: false,
    }
  },
}

export function logsClient(
  ctx: Pick<AdapterContext, 'awsConfig' | 'account' | 'log'>,
): CloudWatchLogsClient {
  return clientFor(ctx, 'logs', (config) => new CloudWatchLogsClient(config))
}

/** A log group as a checkpoint: lines carrying the dye (spec §7.4, §9.8). */
export interface LogsCheckpointOptions extends CheckpointOptions {
  /**
   * Where the dye is in a line: `contains` (the default) finds it anywhere, which suits text and
   * JSON lines alike; a path such as `$.body.orderId` reads a structured line.
   */
  correlate?: string
}

/** A CloudWatch Logs log group: a checkpoint, read-only, that creates nothing (spec §9.8). */
function group(name: RefName, options: LogsCheckpointOptions = {}): CheckpointRef {
  checkRefName('logs.group', name)
  const { correlate, decode: _decode, ...rest } = options
  return defineRef({
    service: 'logs',
    name,
    adapter: logsAdapter,
    checkpoint: {
      kind: 'tap' as const,
      adapter: logsTapAdapter,
      correlate: correlate ?? CONTAINS,
      options: rest,
    },
  })
}

export const logs = { group }
