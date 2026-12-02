// A nested Vitest project for M4's yamlSuite test: YAML scenarios registered as tests next to a
// TypeScript test, sharing the broker that dye-test's global setup starts.
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/fixtures/yaml-suite/*.test.ts'],
    globalSetup: ['src/integrations/vitest/setup.ts'],
    testTimeout: 60_000,
    fileParallelism: true,
    maxWorkers: 2,
  },
})
