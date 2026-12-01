import type { HttpClient } from '../../http/client'
import type { Logger } from '../log'
import type { EnvInfo, Vars } from '../ports'

/** What fixture hooks, cleanup callbacks and readiness checks can use (spec §7.1). */
export interface FixtureContext {
  environment: EnvInfo
  vars: Vars
  api: Readonly<Record<string, HttpClient>>
  http: HttpClient
  /** For generated API clients (spec §7.9). */
  fetch: typeof fetch
  aws: { readonly config: Readonly<Record<string, unknown>> }
  log: Logger
}

/** JSON-serialisable data: what a fixture remembers, and what the ledger stores. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json }

export interface FixtureCreateContext<R = unknown> extends FixtureContext {
  /** The run creating the fixture. */
  run: R
  /** Data of fixtures this run created earlier, by trace id. */
  fixtures: Readonly<Record<string, unknown>>
}

export interface FixtureDefinition<P, D> {
  create(ctx: FixtureCreateContext, params: P): Promise<D> | D
  /**
   * Must work from `data` and `ctx` alone, with no closures over the run: after a crash, `dye sweep`
   * calls it from another process (spec §11.2).
   */
  delete(ctx: FixtureContext, data: D): Promise<void> | void
}

const FIXTURE = Symbol.for('dye-test.fixture')

export interface Fixture<P = unknown, D = unknown> extends FixtureDefinition<P, D> {
  readonly name: string
  readonly [FIXTURE]: true
}

/** Defines a fixture type, registered by name so cleanup can be replayed (spec §7.1, §11). */
export function defineFixture<P = void, D extends Json = Json>(
  name: string,
  definition: FixtureDefinition<P, D>,
): Fixture<P, D> {
  return Object.freeze({
    name,
    create: definition.create,
    delete: definition.delete,
    [FIXTURE]: true as const,
  })
}

export function isFixture(value: unknown): value is Fixture {
  return typeof value === 'object' && value !== null && (value as Fixture)[FIXTURE] === true
}
