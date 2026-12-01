// A nested Vitest project for the M3 exit check: two test files tap one topic through the broker
// that dye-test's global setup starts.
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/fixtures/broker/*.test.ts'],
    globalSetup: ['src/integrations/vitest/setup.ts'],
    testTimeout: 60_000,
    fileParallelism: true,
    maxWorkers: 2,
  },
})
