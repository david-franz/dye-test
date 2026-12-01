import { defineConfig } from 'tsdown'

export default defineConfig([
  {
    // Library entry points. Keep in sync with "exports" in package.json (spec §3.1).
    entry: {
      index: 'src/index.ts',
      aws: 'src/aws/index.ts',
      'vitest/index': 'src/integrations/vitest/index.ts',
      'vitest/setup': 'src/integrations/vitest/setup.ts',
      'jest/setup': 'src/integrations/jest/setup.ts',
      'jest/teardown': 'src/integrations/jest/teardown.ts',
    },
    format: ['esm', 'cjs'],
    platform: 'node',
    target: 'node22',
    dts: true,
    sourcemap: true,
    clean: true,
    publint: true,
    attw: { profile: 'node16' },
  },
  {
    // The CLI, published as both `dye` and `dye-test`.
    entry: { cli: 'src/cli/index.ts' },
    format: ['esm'],
    platform: 'node',
    target: 'node22',
    dts: false,
    sourcemap: true,
    clean: false,
  },
])
