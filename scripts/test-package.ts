import { execFileSync, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const temp = mkdtempSync(join(tmpdir(), 'yeet-package-'))
const compiler = join(root, 'node_modules/typescript/bin/tsc')

// Keep the consumers outside the checkout so self-references and hoisted
// dependencies cannot conceal missing exports or declaration dependencies.
function npm(cwd: string, ...args: string[]) {
  return execFileSync(
    'npm',
    [
      ...args,
      '--offline',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--cache',
      join(temp, 'cache'),
    ],
    { cwd, encoding: 'utf8' },
  )
}

try {
  const packed = npm(
    root,
    'pack',
    '--silent',
    '--pack-destination',
    temp,
  ).trim()
  for (const [runtime, module] of [
    ['node', 'nodenext'],
    ['bun', 'preserve'],
  ] as const) {
    const cwd = join(temp, runtime)
    mkdirSync(cwd)
    writeFileSync(
      join(cwd, 'package.json'),
      JSON.stringify({ private: true, type: 'module' }),
    )
    npm(cwd, 'install', join(temp, packed))
    writeFileSync(
      join(cwd, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: 'esnext',
          module,
          types: [],
          verbatimModuleSyntax: true,
        },
      }),
    )
    // Compile a library first. Removing its source forces the consumer to
    // resolve the emitted declarations and run the matching JavaScript.
    const library = join(cwd, 'library.mts')
    copyFileSync(join(root, 'fixtures/package/library.mts'), library)
    execFileSync(
      process.execPath,
      [compiler, '-p', cwd, '--noEmit', 'false', '--declaration'],
      { cwd, stdio: 'inherit' },
    )
    rmSync(library)
    copyFileSync(
      join(root, 'fixtures/package/consumer.mts'),
      join(cwd, 'consumer.mts'),
    )
    execFileSync(process.execPath, [compiler, '-p', cwd], {
      cwd,
      stdio: 'inherit',
    })
    execFileSync(runtime, ['consumer.mts'], { cwd, stdio: 'inherit' })
    // A type rejection alone would also pass if the editor went back to
    // reporting every handler as never. Check what the consumer actually sees.
    copyFileSync(
      join(root, 'fixtures/package/erased-errors.mts'),
      join(cwd, 'erased-errors.mts'),
    )
    const diagnostics = spawnSync(
      process.execPath,
      [compiler, '-p', cwd, '--pretty', 'false'],
      {
        cwd,
        encoding: 'utf8',
      },
    )
    if (diagnostics.error) throw diagnostics.error
    const output = diagnostics.stdout
    if (
      diagnostics.status === 0 ||
      !output.includes('Cannot infer recovery tags from unknown') ||
      !output.includes('Preserve literal _tag values') ||
      output.match(/error TS/g)?.length !== 2
    )
      throw new Error(output + diagnostics.stderr)
    if (runtime === 'bun') {
      // A runner's optimizer hooks must survive bundling without pulling
      // scope ownership into an application that only uses either.
      const bundle = (entry: string) => {
        writeFileSync(join(cwd, 'entry.mjs'), entry)
        return execFileSync(
          'bun',
          [
            'build',
            'entry.mjs',
            '--minify',
            '--target=browser',
            '--format=esm',
          ],
          { cwd, encoding: 'utf8' },
        )
      }
      const rootOnly = bundle("export { either } from '@big-time/yeet'")
      const flowOnly = bundle("export { either } from '@big-time/yeet/flow'")
      if (
        rootOnly.includes('AsyncDisposableStack') ||
        rootOnly.length > flowOnly.length * 1.1
      )
        throw new Error('Root either import retained the scope runtime')
      const hooks =
        bundle(`import { either, scoped, deadline, retry } from '@big-time/yeet'
        import { parse } from '@big-time/yeet/schema'
        import { bytes, text, json, collectText, consume } from '@big-time/yeet/stream'
        for (const fn of [either, scoped, deadline, retry, parse, bytes, text, json, collectText, consume])
          if (typeof fn._observe !== 'function') throw new Error('Missing observer')
        if (typeof either._async !== 'function') throw new Error('Missing delegator')`)
      writeFileSync(join(cwd, 'hooks.mjs'), hooks)
      execFileSync(runtime, ['hooks.mjs'], { cwd, stdio: 'inherit' })
    }
    console.log(`${packed} passed on ${runtime} (${module})`)
  }
} finally {
  rmSync(temp, { recursive: true, force: true })
}
