import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    isolate: false,
    maxWorkers: 4,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['**/*.test.ts', '**/*.test-helper.ts'],
      reporter: ['text', 'json-summary'],
      reportOnFailure: true,
    },
    benchmark: {
      include: ['bench/**/*.bench.ts'],
    },
  },
})
