import { parse } from '@babel/parser'
import traverse from '@babel/traverse'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { YeetTransformResult } from '../src/unplugin/transform.ts'

import yeet from '../src/unplugin.ts'

const moduleName = new URL('../src/index.ts', import.meta.url).href
const streamModuleName = new URL('../src/stream.ts', import.meta.url).href
const combinators = new Set(['either', 'validate', 'firstOf', 'collect'])

let fixtureDir: string | undefined
let fixtureCounter = 0

type Fixture = Record<string, (index: number) => unknown>

export async function importBenchPair<T extends Fixture>(
  source: string,
  name: string,
): Promise<{ runtime: T; lowered: T }> {
  const plugin = yeet.raw({
    experimentalAsync: true,
    moduleNames: [moduleName],
    streamModuleNames: [streamModuleName],
  })
  const result: Pick<YeetTransformResult, 'code'> | null =
    await plugin.transform.handler(source, `bench/${name}.js`)
  assert.ok(result, `No transform for ${name}`)

  // A file-level transform can succeed even when an individual case bails out.
  traverse(parse(result.code, { sourceType: 'module' }), {
    ImportSpecifier(path) {
      const imported = path.node.imported
      if (
        path.parentPath.isImportDeclaration() &&
        path.parentPath.node.source.value === moduleName &&
        imported.type === 'Identifier' &&
        combinators.has(imported.name)
      ) {
        const binding = path.scope.getBinding(path.node.local.name)
        assert.equal(
          binding?.referencePaths.filter((ref) => {
            // Lowered async bodies use either._async to decorate the promise.
            const member = ref.parentPath
            return !(
              imported.name === 'either' &&
              member.isMemberExpression({ computed: false }) &&
              member.get('property').isIdentifier({ name: '_async' })
            )
          }).length,
          0,
          `${name} still calls ${imported.name}`,
        )
      }
    },
  })

  const runtime = await importBenchFixture<T>(source, name)
  const lowered = await importBenchFixture<T>(result.code, name)
  assert.deepEqual(Object.keys(lowered), Object.keys(runtime))
  for (const [key, fn] of Object.entries(runtime)) {
    for (const index of [0, 1]) {
      const expected = await fn(index)
      const actual = await lowered[key]!(index)
      assert.deepStrictEqual(
        actual,
        expected,
        `${name}.${key}(${index}) differs after lowering`,
      )
    }
  }
  return { runtime, lowered }
}

async function importBenchFixture<T>(code: string, name: string): Promise<T> {
  const file = await writeBenchFixture(code, name)
  return (await import(pathToFileURL(file).href)) as T
}

export async function cleanupBenchFixtures(): Promise<void> {
  const dir = fixtureDir
  if (dir === undefined) return
  fixtureDir = undefined
  await rm(dir, { recursive: true, force: true })
}

async function writeBenchFixture(code: string, name: string): Promise<string> {
  fixtureDir ??= await mkdtemp(join(tmpdir(), 'yeet-bench-'))
  const safeName = name.replaceAll(/[^a-zA-Z0-9._-]/g, '-')
  const file = join(fixtureDir, `${safeName}-${fixtureCounter++}.mjs`)
  await writeFile(file, code)
  return file
}
