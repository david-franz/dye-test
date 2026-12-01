import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { scenarioJsonSchema } from '../../../src/yaml/schema'

const ROOT = join(import.meta.dirname, '..', '..', '..')

describe('the JSON Schema (spec §8.6)', () => {
  it('is committed and up to date: run "npm run schema" if this fails', async () => {
    const committed = JSON.parse(await readFile(join(ROOT, 'schema', 'scenario.json'), 'utf8'))
    expect(committed).toEqual(scenarioJsonSchema())
  })

  it('is draft-07, with one schema per step kind', () => {
    const schema = scenarioJsonSchema() as {
      $schema: string
      required: string[]
      additionalProperties: boolean
      properties: { steps: { items: { anyOf: { required: string[] }[] } } }
    }
    expect(schema.$schema).toBe('http://json-schema.org/draft-07/schema#')
    expect(schema.required).toEqual(['name', 'steps'])
    expect(schema.additionalProperties).toBe(false)
    expect(schema.properties.steps.items.anyOf.map((s) => [...s.required].sort())).toEqual([
      ['put'],
      ['reach'],
      ['never', 'within'],
      ['eventually'],
      ['call'],
      ['aws'],
      ['run'],
      ['sleep'],
    ])
  })

  it('ships with the package', async () => {
    const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
    expect(pkg.files).toContain('schema')
    expect(pkg.exports['./schema/scenario.json']).toBe('./schema/scenario.json')
  })
})
