import { type CheckpointRef, isCheckpointRef, isSourceRef, type SourceRef } from './adapters'
import { DyeConfigError } from './errors'

export type SourceMap = Record<string, SourceRef>
export type CheckpointMap = Record<string, CheckpointRef>
/** No names: a run without a flow takes source and checkpoint objects only. */
export type NoRefs = Record<never, never>

/** A named, reusable description of one pipeline (spec §2, §7.1). */
export interface Flow<S extends SourceMap = SourceMap, C extends CheckpointMap = CheckpointMap> {
  readonly name: string
  readonly sources: Readonly<S>
  readonly checkpoints: Readonly<C>
}

/**
 * Defines a flow. Inside `dye.run(flow, fn)`, `run.put` and `run.reach` take the flow's names, so
 * a typo is a compile error.
 */
export function defineFlow<S extends SourceMap = NoRefs, C extends CheckpointMap = NoRefs>(
  name: string,
  definition: { sources?: S; checkpoints?: C } = {},
): Flow<S, C> {
  if (!name) throw new DyeConfigError('defineFlow needs a name.')
  const sources = { ...(definition.sources ?? ({} as S)) }
  const checkpoints = { ...(definition.checkpoints ?? ({} as C)) }

  for (const [key, ref] of Object.entries(sources)) {
    if (!isSourceRef(ref)) {
      throw new DyeConfigError(
        `Flow "${name}": source "${key}" isn't a source. Use a factory from dye-test/aws, e.g. kinesis.stream(...).`,
      )
    }
  }
  const names = [...Object.keys(sources), ...Object.keys(checkpoints)]
  for (const [key, ref] of Object.entries(checkpoints)) {
    if (!isCheckpointRef(ref)) {
      throw new DyeConfigError(
        `Flow "${name}": checkpoint "${key}" isn't a checkpoint. Lookups and taps need their options, e.g. dynamodb.table(name, { key }).`,
      )
    }
    const after = ref.checkpoint.options.after
    if (after !== undefined && (after === key || !names.includes(after))) {
      throw new DyeConfigError(
        `Flow "${name}": checkpoint "${key}" has after: "${after}", which isn't another source or checkpoint in the flow (${names.join(', ')}).`,
      )
    }
  }
  return Object.freeze({
    name,
    sources: Object.freeze(sources),
    checkpoints: Object.freeze(checkpoints),
  })
}

export function isFlow(value: unknown): value is Flow {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Flow).name === 'string' &&
    typeof (value as Flow).sources === 'object' &&
    typeof (value as Flow).checkpoints === 'object'
  )
}
