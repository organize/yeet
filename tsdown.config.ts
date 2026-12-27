import { defineConfig, type UserConfig } from 'tsdown'

const runtimeConfig = {
  name: 'runtime',
  // Let declaration emit find public names for types shared across private
  // chunks even when the consumer imports only one subpath.
  banner: ({ fileName }) =>
    fileName === 'index.d.mts'
      ? { dts: "import type {} from '@big-time/yeet/protocol'" }
      : /^(flow|schema|stream|testing)\.d\.mts$/.test(fileName)
        ? { dts: "import type {} from '@big-time/yeet'" }
        : undefined,
  entry: {
    index: 'src/index.ts',
    diagnostics: 'src/diagnostics.ts',
    flow: 'src/flow.ts',
    protocol: 'src/protocol.ts',
    result: 'src/either.ts',
    schema: 'src/schema.ts',
    stream: 'src/stream.ts',
    testing: 'src/testing.ts',
  },
  format: ['esm'],
  clean: true,
  sourcemap: true,
  minify: true,
  platform: 'neutral',
  target: 'es2025',
  fixedExtension: true,
  deps: {
    neverBundle: [
      'better-result',
      'vitest',
      'oxfmt',
      'oxlint',
      'oxlint-tsgolint',
      'tsdown',
      'typescript',
    ],
  },
} satisfies UserConfig

const unpluginConfig = {
  name: 'unplugin',
  banner: ({ fileName }) =>
    fileName.startsWith('unplugin/')
      ? { dts: "import type {} from '@big-time/yeet/unplugin'" }
      : undefined,
  entry: [
    'src/unplugin.ts',
    'src/unplugin/vite.ts',
    'src/unplugin/rollup.ts',
    'src/unplugin/webpack.ts',
    'src/unplugin/rspack.ts',
    'src/unplugin/esbuild.ts',
    'src/unplugin/bun.ts',
  ],
  format: ['esm'],
  clean: false,
  sourcemap: true,
  minify: true,
  platform: 'node',
  target: 'es2025',
  fixedExtension: true,
  deps: {
    onlyBundle: false,
    dts: {
      neverBundle: ['unplugin'],
    },
  },
} satisfies UserConfig

export default defineConfig([runtimeConfig, unpluginConfig])
