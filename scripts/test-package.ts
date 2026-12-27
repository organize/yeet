import { execFileSync, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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

// A second import in the same program can accidentally supply names for
// shared types. Compile each entry alone, then check its emitted declaration.
function checkEntries(cwd: string) {
  const probes = {
    flow: "export const decline = y.left('no'); export const ok = y.right(1); export const step = () => y.attempt(() => 42)",
    result:
      "export const value = y.right(1); export const failure = y.left('no')",
    protocol: 'export type Step = y.OwnedStep<never, 42>',
    diagnostics: 'export const trace = y.createTrace()',
    schema:
      'export const parse = y.parse(y.eitherSchema(), {}); export const exit = y.parse(y.exitSchema(), {})',
    stream: "export const read = () => y.text(new Response('hi'))",
    testing:
      'export const run = y.schedule(async ({ choose }) => choose.at("east", { ready: 1, jam: 0 })); export const compared = y.compareSchedules(async () => ({ a: 1 }), async () => ({ a: 2 }))',
    unplugin: 'export const plugin = y.default',
  }
  const dir = join(cwd, 'isolated')
  mkdirSync(dir)
  for (const [entry, probe] of [
    ...Object.entries(probes),
    ...['vite', 'rollup', 'webpack', 'rspack', 'esbuild', 'bun'].map(
      (adapter) => [`unplugin/${adapter}`, probes.unplugin] as const,
    ),
  ]) {
    const source = join(dir, 'entry.mts')
    writeFileSync(
      source,
      `import ${entry === 'protocol' ? 'type ' : ''}* as y from '@big-time/yeet/${entry}'
${probe}
`,
    )
    const compile = (file: string, ...args: string[]) => {
      writeFileSync(
        join(dir, 'tsconfig.json'),
        JSON.stringify({
          extends: '../tsconfig.json',
          files: [file],
        }),
      )
      execFileSync(process.execPath, [compiler, '-p', dir, ...args], {
        cwd,
        stdio: 'inherit',
      })
    }
    compile(
      'entry.mts',
      '--noEmit',
      'false',
      '--declaration',
      '--emitDeclarationOnly',
    )
    rmSync(source)
    const emitted = readFileSync(join(dir, 'entry.d.mts'), 'utf8')
    if (/node_modules|\/dist\//.test(emitted))
      throw new Error(`Private path in ${entry}: ${emitted}`)
    compile('entry.d.mts')
  }
}

function checkNames(cwd: string) {
  const declarations = readFileSync(join(cwd, 'library.d.mts'), 'utf8')
    .replaceAll('import("@big-time/yeet").', '')
    .replaceAll('import("@big-time/yeet/protocol").', 'protocol.')
  for (const name of [
    'build(): Generator<Left<never> | protocol.ResourceStep<',
    'race: Exit<never,',
    'edition: Exit<never, 1, {',
    'publish: () => DelegablePromise<Exit<never, 1,',
    'open: () => protocol.OwnedStep<',
    'monitor: () => protocol.OwnedStep<ExitError<',
    'Child<Exit<never, 1,',
    'Promise<Fork<Exit<never, 1,',
  ]) {
    if (!declarations.includes(name))
      throw new Error(`Missing ${name} in emitted library:
${declarations}`)
  }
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
    checkNames(cwd)
    rmSync(library)
    copyFileSync(
      join(root, 'fixtures/package/consumer.mts'),
      join(cwd, 'consumer.mts'),
    )
    copyFileSync(
      join(root, 'fixtures/package/replay.mts'),
      join(cwd, 'replay.mts'),
    )
    execFileSync(process.execPath, [compiler, '-p', cwd], {
      cwd,
      stdio: 'inherit',
    })
    execFileSync(runtime, ['consumer.mts'], { cwd, stdio: 'inherit' })
    // Exchange actual JSON between processes, including the original,
    // minimized and nearby passing schedules, in both directions.
    const saved = execFileSync(
      runtime,
      [
        '-e',
        "import {record} from './replay.mts'; console.log(JSON.stringify(await record()))",
      ],
      { cwd, encoding: 'utf8' },
    )
    execFileSync(
      runtime === 'node' ? 'bun' : 'node',
      [
        '-e',
        "import {verify} from './replay.mts'; await verify(JSON.parse(process.env.YEET_REPLAY))",
      ],
      { cwd, env: { ...process.env, YEET_REPLAY: saved }, stdio: 'inherit' },
    )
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
    checkEntries(cwd)
    console.log(`${packed} passed on ${runtime} (${module})`)
  }
} finally {
  rmSync(temp, { recursive: true, force: true })
}
