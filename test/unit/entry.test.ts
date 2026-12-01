import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/** Every package a module imports at runtime, following relative imports. Type-only ones are erased. */
function runtimePackages(entry: string): Set<string> {
  const seen = new Set<string>()
  const packages = new Set<string>()
  const visit = (file: string) => {
    if (seen.has(file)) return
    seen.add(file)
    const source = readFileSync(file, 'utf8')
    for (const match of source.matchAll(
      /^(?:import|export)\s+(type\s+)?[^;'"]*?from\s+['"]([^'"]+)['"]/gm,
    )) {
      const [, typeOnly, specifier = ''] = match
      if (typeOnly) continue
      if (!specifier.startsWith('.')) {
        packages.add(specifier)
        continue
      }
      const base = resolve(dirname(file), specifier)
      const next = [`${base}.ts`, `${base}/index.ts`].find((candidate) => existsSync(candidate))
      if (next) visit(next)
    }
  }
  visit(resolve(entry))
  return packages
}

describe('package entries', () => {
  it("keep the service clients out of 'dye-test', so only 'dye-test/aws' loads them", () => {
    const services = /^@aws-sdk\/(client-(kinesis|sqs|sns|s3|dynamodb)|lib-dynamodb)$/
    const main = [...runtimePackages('src/index.ts')].filter((p) => p.startsWith('@aws-sdk/'))
    expect(main.sort()).toEqual(['@aws-sdk/client-sts', '@aws-sdk/credential-providers'])
    expect([...runtimePackages('src/aws/index.ts')].some((p) => services.test(p))).toBe(true)
  })
})
