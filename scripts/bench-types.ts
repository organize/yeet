import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const compiler = join(root, 'node_modules/typescript/bin/tsc')
const sizes = [8, 32, 128, 256]
const modes = [
  'plain',
  'either',
  'scoped',
  'spawn',
  'shared',
  'graph',
  'policy',
  'first',
] as const
type Mode = (typeof modes)[number]
type Sample = { checkMs: number; instantiations: number; types: number }

// Grow one heterogeneous graph. Force both the leaf results and every
// correlated open error through a named acquisition and a child join.
function graph(ids: number[]): string {
  return `import { scoped, resource, left, right, recover, type Either } from '@big-time/yeet'
declare function open<I extends number>(db: string, id: I): Either<{ _tag: \`E\${I}\`; id: I }, I>
declare function lookup(id: number): Promise<Either<{ _tag: 'Missing'; id: number }, number>>
const database = resource(() => 'db', { release: () => left({ _tag: 'Flush' }) }).shared()
const services = resource({
  ${ids.map((i) => `s${i}: resource(function* () { return yield* open(yield* database, ${i}) }),`).join('\n  ')}
})
const result = await scoped(async function* (signal) {
  const handles = yield* services
  const { price, replica } = yield* signal.forkAll({
    price: async function* () {
      return yield* recover(lookup(handles.s0), { Missing: async e => right(e.id) })
    },
    replica: async function* (child) {
      return yield* child.forkFirst([() => lookup(handles.s0), () => left({ _tag: 'Offline' })])
    }
  })
  return { handles, price, replica }
})
if (result._tag === 'Right') {
  ${ids.map((i) => `result.value.handles.s${i} satisfies ${i}`).join('\n  ')}
  result.value.price satisfies number
  result.value.replica satisfies number
} else {
  const error = result.error
  switch (error._tag) {
    ${ids.map((i) => `case 'E${i}': error.id satisfies ${i}; break`).join('\n    ')}
    case 'AllFailed': error.errors.length satisfies 2; break
    case 'CleanupFailed': case 'Rejected': case 'Aborted': case 'Suppressed': break
    default: error satisfies never
  }
}
`
}

// Every worker has its own refusal and a shared cache miss. Check both
// the recovered success and each delay handler's correlation with its key.
function policy(ids: number[]): string {
  return `import { scoped, retry, recover, right, type Either } from '@big-time/yeet'
declare function read<I extends number>(i: I): Promise<Either<
  { _tag: \`Busy\${I}\`; id: I } | { _tag: 'Miss' }, I
>>
const batch = await retry(owner => scoped(owner, child => child.forkAll({
  ${ids.map((i) => `d${i}: () => recover(read(${i}), { Miss: () => right('empty') }),`).join('\n  ')}
})), {
  attempts: 2,
  on: {
    ${ids.map((i) => `Busy${i}: error => error.id satisfies ${i},`).join('\n    ')}
  }
})
if (batch._tag === 'Right') {
  ${ids.map((i) => `batch.value.d${i} satisfies ${i} | 'empty'`).join('\n  ')}
}`
}

function fixture(mode: Mode, size: number): string {
  const ids = Array.from({ length: size }, (_, i) => i)
  if (mode === 'policy') return policy(ids)
  if (mode === 'graph') return graph(ids)
  if (mode === 'first')
    return `import { resource, scoped, type Either } from '@big-time/yeet'
declare function open<I extends number>(id: I): Either<{ _tag: 'Offline', id: I }, I>
const choice = resource.first([
  ${ids.map((i) => `resource(() => open(${i}), () => {}),`).join('\n  ')}
]).shared()
const result = await scoped(async function* () {
  return yield* resource({ a: choice, b: choice })
})
if (result._tag === 'Right') {
  result.value.a satisfies ${ids.join(' | ')}
  result.value.b satisfies typeof result.value.a
} else if (result.error._tag === 'AllFailed') {
  const { errors } = result.error
  errors.length satisfies ${size}
  ${ids.map((i) => `if (errors[${i}]._tag === 'Offline') errors[${i}].id satisfies ${i}`).join('\n  ')}
}`
  const spawn = mode === 'spawn' || mode === 'shared'
  const scoped = mode === 'scoped' || spawn
  const tags = mode === 'shared' ? [0] : ids
  const steps = ids.map((index) => {
    const i = mode === 'shared' ? 0 : index
    return spawn
      ? `yield* spawn(() => left({ _tag: 'E${i}', id: ${i} }))`
      : `yield* attempt(read, () => ({ _tag: 'E${i}', id: ${i} }))`
  })
  const setup =
    mode === 'plain'
      ? `declare const error: ${ids.map((i) => `{ readonly _tag: 'E${i}'; readonly id: ${i} }`).join(' | ')}`
      : `import { ${spawn ? 'left, spawn' : 'attempt'}, ${scoped ? 'scoped' : 'either'} } from '@big-time/yeet${scoped ? '' : '/flow'}'
declare function read(): Promise<number>
const result = await ${scoped ? 'scoped' : 'either'}(async function* () {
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
  ${scoped ? "case 'Aborted': case 'CleanupFailed': case 'Suppressed': break" : ''}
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

// Compile the actual examples against the built declarations, leaving
// out the test driver and all the competing implementations.
function regions(file: string) {
  const source = readFileSync(join(root, 'lab', file), 'utf8')
  return function region(name: string) {
    const parts = source.split(`// #region ${name}\n`)
    if (parts.length !== 2)
      throw new Error(`Expected one ${file} region: ${name}`)
    return parts[1]!.split('// #endregion')[0]!
  }
}

function passportCases() {
  const region = regions('nightmare-passport.mts')
  return ['native', 'direct', 'syncReplies', 'replies'].map((route) => {
    const yeet = route !== 'native'
    const program = `
${yeet ? "import { acquire, left, right, scoped } from '@big-time/yeet'" : ''}
${region('visit')}
${yeet ? region('tasks') : ''}
${yeet && route !== 'direct' ? region('questions') : ''}
${region(route)}
declare const visit: Visit
const result = await ${route}(visit)
if (result._tag === 'Right') {
  result.value.stamp.serial satisfies number
  result.value.receipt.paid satisfies number
} else {
  const error = result.error
  switch (error._tag) {
    case 'Busy': case 'Declined': case 'Aborted': break
    ${yeet ? "case 'Rejected': break" : ''}
    case 'CleanupFailed':
      error.failures[0].cause._tag satisfies 'Jam' | 'Rejected'
      break
    case 'Suppressed':
      error.suppressed[0].cause._tag satisfies 'Jam' | 'Rejected'
      break
    default: error satisfies never
  }
}
`
    return {
      mode: `passport-${route}`,
      size: 2,
      program,
      samples: [] as Sample[],
    }
  })
}

function exchangeCases() {
  const region = regions('rendezvous.mts')
  const routes = [
    'callbacks',
    'iterator',
    'rendezvous',
    'compact',
    'promises',
    'asyncIterator',
    'forks',
    'oneFork',
  ]
  return routes.map((route) => {
    const yeet = route === 'forks' || route === 'oneFork'
    const example = route === 'compact' ? 'rendezvous' : route
    // Choose a single factory before checking the peers. A union of
    // both implementations would charge each row for its competitor.
    const factory = route === 'compact' ? 'compact' : 'generator'
    const driver =
      example === 'rendezvous'
        ? [
            region('ports'),
            region('matching'),
            region(factory),
            `const port = ${factory}Port`,
            region('channels'),
            region('client'),
            region('hybrid'),
          ].join('\n')
        : ''
    const program = `
${yeet ? "import { scoped, right, type Exit } from '@big-time/yeet'" : ''}
${driver}
${region('workload')}
${route === 'oneFork' ? region('callbacks') : ''}
${region(example)}
declare const load: Load
const result = await ${example}(32, 32, load)
type Totals = readonly [number, number]
type Expected = ${yeet ? 'Exit<never, Totals>' : 'Totals'}
type Actual = typeof result
const exact: 0 extends 1 & Actual ? false :
  [Actual, Expected] extends [Expected, Actual] ? true : false = true
`
    return {
      mode: `exchange-${route}`,
      size: 32,
      program,
      samples: [] as Sample[],
    }
  })
}

const focus = process.argv.includes('--passport')
  ? 'passport'
  : process.argv.includes('--exchange')
    ? 'exchange'
    : undefined
const cases =
  focus === 'exchange'
    ? exchangeCases()
    : focus === 'passport'
      ? passportCases()
      : []
if (!focus) {
  for (const size of sizes) {
    for (const mode of modes)
      cases.push({ mode, size, program: fixture(mode, size), samples: [] })
  }
}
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
      writeFileSync(join(dir, 'consumer.mts'), entry.program)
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
  join(
    root,
    focus ? `bench-results.${focus}.types.json` : 'bench-results.types.json',
  ),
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
