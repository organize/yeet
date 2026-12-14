import { execFileSync } from 'node:child_process'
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
    copyFileSync(
      join(root, 'fixtures/package/consumer.mts'),
      join(cwd, 'consumer.mts'),
    )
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
    execFileSync(process.execPath, [compiler, '-p', cwd], {
      cwd,
      stdio: 'inherit',
    })
    execFileSync(runtime, ['consumer.mts'], { cwd, stdio: 'inherit' })
    console.log(`${packed} passed on ${runtime} (${module})`)
  }
} finally {
  rmSync(temp, { recursive: true, force: true })
}
