/**
 * A named, reusable description of one pipeline (spec §2, §7.1). In M1 a flow only carries names;
 * the source and checkpoint adapters arrive in M2 and M3.
 */
export interface Flow<
  S extends Record<string, unknown> = Record<string, unknown>,
  C extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly name: string
  readonly sources: Readonly<S>
  readonly checkpoints: Readonly<C>
}

export function defineFlow<
  S extends Record<string, unknown> = Record<string, never>,
  C extends Record<string, unknown> = Record<string, never>,
>(name: string, definition: { sources?: S; checkpoints?: C } = {}): Flow<S, C> {
  return Object.freeze({
    name,
    sources: Object.freeze({ ...(definition.sources ?? ({} as S)) }),
    checkpoints: Object.freeze({ ...(definition.checkpoints ?? ({} as C)) }),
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
