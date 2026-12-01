// Writes schema/scenario.json from the scenario schema (spec §8.6): `npm run schema`.
// A unit test fails if the committed file is stale.

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { scenarioJsonSchema } from '../src/yaml/schema'

const dir = join(import.meta.dirname, '..', 'schema')
await mkdir(dir, { recursive: true })
await writeFile(join(dir, 'scenario.json'), `${JSON.stringify(scenarioJsonSchema(), null, 2)}\n`)
console.log('wrote schema/scenario.json')
