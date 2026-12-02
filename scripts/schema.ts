// Writes the generated files that are committed: `npm run schema`. Unit tests fail if either is stale.
// - schema/scenario.json, from the scenario schema (spec §8.6);
// - docs/iam/dye-test-policy.json, the example IAM policy init writes (spec §16.1).

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { EXAMPLE_ACCOUNT, iamPolicyTemplate } from '../src/cli/templates'
import { scenarioJsonSchema } from '../src/yaml/schema'

const root = join(import.meta.dirname, '..')
await mkdir(join(root, 'schema'), { recursive: true })
await writeFile(
  join(root, 'schema', 'scenario.json'),
  `${JSON.stringify(scenarioJsonSchema(), null, 2)}\n`,
)
console.log('wrote schema/scenario.json')
await mkdir(join(root, 'docs', 'iam'), { recursive: true })
await writeFile(
  join(root, 'docs', 'iam', 'dye-test-policy.json'),
  iamPolicyTemplate([EXAMPLE_ACCOUNT]),
)
console.log('wrote docs/iam/dye-test-policy.json')
