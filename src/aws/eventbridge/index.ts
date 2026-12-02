import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge'
import {
  type AdapterContext,
  type CheckpointOptions,
  type CheckpointRef,
  defineRef,
  type RefName,
  type SourceAdapter,
  type SourceRef,
} from '../../core/adapters'
import { isArn } from '../../core/arn'
import { DyeConfigError } from '../../core/errors'
import { CONTAINS } from '../../core/taps/buffer'
import { clientFor } from '../clients'
import { checkPutOptions, sendOptions } from '../encode'
import { arnFor, checkedArn, checkRefName, explainAwsError } from '../resources'
import { eventbridgeTapAdapter } from './tap'

/** `arn:aws:events:<region>:<account>:event-bus/<name>` → `<name>`. */
function busName(resource: string): string {
  return resource.replace(/^event-bus\//, '')
}

export const eventbridgeAdapter: SourceAdapter = {
  service: 'eventbridge',
  scheme: 'eventbridge',

  async resolve(ctx, name) {
    if (isArn(name)) {
      const arn = checkedArn(ctx, name, 'events')
      return {
        service: 'eventbridge',
        name: busName(arn.resource),
        target: name,
        arn: name,
        account: arn.account,
        region: arn.region,
        fifo: false,
      }
    }
    return {
      service: 'eventbridge',
      name,
      target: name,
      arn: arnFor(ctx, 'events', `event-bus/${name}`),
      account: ctx.account,
      region: ctx.environment.region,
      fifo: false,
    }
  },

  /**
   * One `PutEvents` entry (spec §7.3): the payload is the event's `detail`, with the `source` and
   * `detailType` the application's rules match on. There's no marker: an event has nowhere to carry
   * one without changing `detail`. Nothing is cleaned up; the application consumes events.
   */
  async put(ctx, target, { payload, options }) {
    checkPutOptions('EventBridge', options, ['source', 'detailType', 'resources'])
    if (!options.source || !options.detailType) {
      throw new DyeConfigError(
        `EventBridge puts need source and detailType, which the bus's rules match on (bus ${target.name}).`,
      )
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new DyeConfigError(
        `EventBridge puts need an object: it becomes the event's detail (bus ${target.name}).`,
      )
    }
    for (const resource of options.resources ?? []) {
      if (isArn(resource)) ctx.guard.assertArn(resource)
    }
    let out: {
      FailedEntryCount?: number
      Entries?: { EventId?: string; ErrorCode?: string; ErrorMessage?: string }[]
    }
    try {
      out = await eventbridgeClient(ctx).send(
        new PutEventsCommand({
          Entries: [
            {
              EventBusName: target.target,
              Source: options.source,
              DetailType: options.detailType,
              Detail: JSON.stringify(payload),
              ...(options.resources?.length ? { Resources: options.resources } : {}),
            },
          ],
        }),
        sendOptions(ctx),
      )
    } catch (error) {
      throw explainAwsError(error, {
        action: 'events:PutEvents',
        resource: `Event bus ${target.name}`,
      })
    }
    // PutEvents answers 200 even when an entry failed; the entry carries the error.
    const entry = out.Entries?.[0]
    if ((out.FailedEntryCount ?? 0) > 0 || !entry?.EventId) {
      const failure = Object.assign(
        new Error(
          `${entry?.ErrorCode ?? 'Failed'}: ${entry?.ErrorMessage ?? 'no event id returned'}`,
        ),
        { name: entry?.ErrorCode ?? 'PutEventsFailed' },
      )
      throw explainAwsError(failure, {
        action: 'events:PutEvents',
        resource: `Event bus ${target.name}`,
      })
    }
    return { meta: { eventId: entry.EventId } }
  },
}

export function eventbridgeClient(
  ctx: Pick<AdapterContext, 'awsConfig' | 'account' | 'log'>,
): EventBridgeClient {
  return clientFor(ctx, 'eventbridge', (config) => new EventBridgeClient(config))
}

/** An event bus as a checkpoint: seen through the logs of its rules' targets (spec §9.9). */
export interface EventBridgeCheckpointOptions extends CheckpointOptions {
  /** A path into the event's `detail` (`$.body.orderId`), or `contains` (the default). */
  correlate?: string
  /** The log groups that see its events, instead of the ones found from its rules. */
  logs?: string | readonly string[]
}

/**
 * An EventBridge event bus, by name or ARN: a source (spec §7.3), and with options also a
 * checkpoint. `default` is the default bus.
 */
function bus(name: RefName): SourceRef
function bus(name: RefName, options: EventBridgeCheckpointOptions): SourceRef & CheckpointRef
function bus(name: RefName, options?: EventBridgeCheckpointOptions): SourceRef {
  checkRefName('eventbridge.bus', name)
  const base = {
    service: 'eventbridge',
    name,
    adapter: eventbridgeAdapter,
    source: eventbridgeAdapter,
  }
  if (!options) return defineRef(base)
  const { correlate, logs, decode: _decode, ...rest } = options
  return defineRef({
    ...base,
    checkpoint: {
      kind: 'tap' as const,
      adapter: eventbridgeTapAdapter,
      correlate: correlate ?? CONTAINS,
      options: {
        ...rest,
        ...(logs !== undefined ? { logs: typeof logs === 'string' ? [logs] : [...logs] } : {}),
      },
    },
  })
}

export const eventbridge = { bus }
