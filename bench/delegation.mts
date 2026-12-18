import assert from 'node:assert/strict'
import { getHeapStatistics } from 'node:v8'

import { either } from '../src/index.ts'
import { parse, type StandardSchemaV1 } from '../src/schema.ts'

const schema: StandardSchemaV1<unknown, number> = {
  '~standard': {
    version: 1,
    vendor: 'example',
    validate: (v) =>
      typeof v === 'number'
        ? { value: v }
        : { issues: [{ message: 'invalid' }] },
  },
}

// oxlint-disable typescript/promise-function-async
async function* normal() {
  return yield* await parse(schema, 42)
}
async function* direct() {
  return yield* parse(schema, 42)
}
const cases = {
  observe: () => parse(schema, 42),
  normal: () => either(normal),
  direct: () => either(direct),
}
// oxlint-enable typescript/promise-function-async
const iterations = 16384
function allocated() {
  return (
    (getHeapStatistics() as { total_allocated_bytes?: number })
      .total_allocated_bytes ?? 0
  )
}
for (const [name, run] of Object.entries(cases)) {
  if (process.argv[2] && process.argv[2] !== name) continue
  const samples = []
  for (let i = 0; i < 10; i++) {
    const start = performance.now()
    const before = allocated()
    let sum = 0
    for (let j = 0; j < iterations; j++) {
      const outcome = await run()
      if (outcome._tag === 'Right') sum += outcome.value
    }
    assert.equal(sum, 42 * iterations)
    if (i >= 3)
      samples.push({
        ns: ((performance.now() - start) * 1e6) / iterations,
        bytes: (allocated() - before) / iterations,
      })
  }
  console.log(
    name,
    Math.round(samples.sort((a, b) => a.ns - b.ns)[3]!.ns),
    Math.round(samples.sort((a, b) => a.bytes - b.bytes)[3]!.bytes),
  )
}
