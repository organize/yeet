import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const compiler = join(root, 'node_modules/typescript/bin/tsc')
const sizes = [8, 32, 128, 256]
const modes = ['plain', 'either', 'scoped', 'spawn', 'shared'] as const
type Mode = (typeof modes)[number]
type Sample = { checkMs: number; instantiations: number; types: number }

function fixture(mode: Mode, size: number): string {
  const ids = Array.from({ length: size }, (_, i) => i)
  const spawn = mode === 'spawn' || mode === 'shared'
  const scoped = mode === 'scoped' || spawn
  const tags = mode === 'shared' ? [0] : ids
  const steps = ids.map((index) => {
    const i = mode === 'shared' ? 0 : index
    return spawn
      ? `yield* signal.spawn(() => left({ _tag: 'E${i}', id: ${i} }))`
      : `yield* attempt(read, () => ({ _tag: 'E${i}', id: ${i} }))`
  })
  const setup =
    mode === 'plain'
      ? `declare const error: ${ids.map((i) => `{ readonly _tag: 'E${i}'; readonly id: ${i} }`).join(' | ')}`
      : `import { ${spawn ? 'left' : 'attempt'}, ${scoped ? 'scoped' : 'either'} } from '@big-time/yeet${scoped ? '' : '/flow'}'
declare function read(): Promise<number>
const result = await ${scoped ? 'scoped' : 'either'}(async function* (${spawn ? '{ signal }' : ''}) {
  ${steps.join('\n  ')}
  return 42
})
if (result._tag === 'Right') {
  result.value satisfies number
  throw new Error()
}
const error = result.error`

  // Force the checker to use every inferred tag and its correlated payload.
  return `${setup}
switch (error._tag) {
  ${tags.map((i) => `case 'E${i}': error.id satisfies ${i}; break`).join('\n  ')}
  ${mode === 'plain' ? '' : "case 'Rejected': break"}
  ${scoped ? "case 'Aborted': case 'Suppressed': break" : ''}
  default: error satisfies never
}
`
}

function tsc(...args: string[]): string {
  return execFileSync(process.execPath, [compiler, ...args], {
    cwd: root,
    encoding: 'utf8',
  })
}

function sample(project: string): Sample {
  const output = tsc(
    '--project',
    project,
    '--extendedDiagnostics',
    '--pretty',
    'false',
    '--locale',
    'en',
  )
  function metric(label: string, unit = ''): number {
    const match = new RegExp(`^${label}:\\s+([0-9.]+)${unit}\\s*$`, 'm').exec(
      output,
    )
    if (!match?.[1])
      throw new Error(`Missing ${label} in compiler output\n${output}`)
    return Number(match[1])
  }
  return {
    checkMs: Math.round(metric('Check time', 's') * 1000),
    instantiations: metric('Instantiations'),
    types: metric('Types'),
  }
}

const cases = sizes.flatMap((size) =>
  modes.map((mode) => ({ mode, size, samples: [] as Sample[] })),
)
const version = tsc('--version').trim()
console.log(version)
// Inside the package so NodeNext resolves self-references through package exports.
const dir = mkdtempSync(join(root, '.yeet-types-'))
try {
  const project = join(dir, 'tsconfig.json')
  writeFileSync(
    project,
    JSON.stringify({
      compilerOptions: {
        target: 'esnext',
        module: 'nodenext',
        strict: true,
        noEmit: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        types: [],
        skipLibCheck: true,
        singleThreaded: true,
      },
      files: ['consumer.mts'],
    }),
  )
  // One discarded pass then five independent compiler processes per fixture.
  for (let pass = 0; pass <= 5; pass++) {
    for (const entry of pass % 2 ? cases : cases.toReversed()) {
      writeFileSync(join(dir, 'consumer.mts'), fixture(entry.mode, entry.size))
      try {
        const result = sample(project)
        if (pass) entry.samples.push(result)
      } catch (cause) {
        throw new Error(`Failed ${entry.mode} at size ${entry.size}`, {
          cause,
        })
      }
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

const results = cases.map(({ mode, size, samples }) => {
  const times = samples.map((s) => s.checkMs).sort((a, b) => a - b)
  return {
    mode,
    size,
    medianMs: times[Math.floor(times.length / 2)],
    minMs: times[0],
    maxMs: times.at(-1),
    instantiations: samples[0]!.instantiations,
    types: samples[0]!.types,
  }
})
console.table(results)
writeFileSync(
  join(root, 'bench-results.types.json'),
  JSON.stringify(
    {
      version,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpu: cpus()[0]?.model,
      results: results.map((row, i) => ({
        ...row,
        samples: cases[i]!.samples,
      })),
    },
    null,
    2,
  ),
)
