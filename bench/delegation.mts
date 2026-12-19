import assert from 'node:assert/strict'
import { getHeapStatistics } from 'node:v8'

import { transformYeet } from '../src/unplugin/transform.ts'

// Compile the actual call sites. Returning a promise from a benchmark thunk
// would hide its use from the optimizer. Compare identical generated modules.
const runtime = new URL('../src/index.ts', import.meta.url).href
const schema = new URL('../src/schema.ts', import.meta.url).href
const operations = {
  observe: 'await parse(schema,42)',
  normal: 'await either(normal)',
  direct: 'await either(direct)',
  inline: 'await either(async function*(){return yield* parse(schema,42)})',
}
const name = process.argv[2] ?? 'observe'
const mode = process.argv[3] ?? 'runtime'
assert.ok(Object.hasOwn(operations, name))
assert.ok(['runtime', 'compiled', 'experimental'].includes(mode))
const source = `
  import {either} from '${runtime}'
  import {parse} from '${schema}'
  const schema={'~standard':{version:1,vendor:'example',validate: v => ({value:v})}}
  async function* normal(){return yield* await parse(schema,42)}
  async function* direct(){return yield* parse(schema,42)}
  export async function run(n){
    let sum=0
    for(let i=0;i<n;i++){
      const outcome=${operations[name as keyof typeof operations]}
      if(outcome._tag==='Right')sum+=outcome.value
    }
    return sum
  }
`
const code =
  mode === 'runtime'
    ? source
    : transformYeet(source, 'delegation.ts', {
        moduleNames: [runtime],
        schemaModuleNames: [schema],
        experimentalAsync: mode === 'experimental',
      })?.code
assert.ok(code)
const { run } = (await import(
  `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
)) as { run: (n: number) => Promise<number> }
function allocated() {
  return (getHeapStatistics() as { total_allocated_bytes?: number })
    .total_allocated_bytes
}
const iterations = 65536
const samples = []
for (let i = 0; i < 20; i++) {
  const before = allocated()
  const start = performance.now()
  const sum = await run(iterations)
  const elapsed = performance.now() - start
  const after = allocated()
  assert.equal(sum, 42 * iterations)
  if (i >= 13)
    samples.push({
      ns: (elapsed * 1e6) / iterations,
      bytes: before && after ? (after - before) / iterations : 0,
    })
}
console.log(
  name,
  mode,
  Math.round(samples.sort((a, b) => a.ns - b.ns)[3]!.ns),
  allocated() === undefined
    ? 'n/a'
    : Math.round(samples.sort((a, b) => a.bytes - b.bytes)[3]!.bytes),
)
