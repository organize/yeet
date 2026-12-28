import assert from 'node:assert/strict'

import { all, left, match, right, scoped } from '../src/index.ts'

// Measure the room left for a rewrite. Both match variants consume the
// same live inputs. Both joins have to produce a fresh tuple.
const paid = right(70)
const busy = left({ _tag: 'Busy', delay: 5 })
function decide(i: number) {
  const result = i % 2 ? paid : busy
  return match(result, {
    Right: (cents) => cents,
    Busy: (refusal) => -refusal.delay,
  })
}

function branch(i: number) {
  const result = i % 2 ? paid : busy
  return result._tag === 'Right' ? result.value : -result.error.delay
}

function pair(i: number) {
  return all([right(i), right(i + 1)])
}

function tuple(i: number) {
  return right([i, i + 1])
}

function direct(i: number) {
  return scoped(() => right(i))
}

function generator(i: number) {
  return scoped(async function* () {
    return yield* right(i)
  })
}

function measure(run: (i: number) => number, count: number) {
  let total = 0
  for (let i = 0; i < count; i++) total += run(i)
  return total
}

async function scopes(run: typeof direct, count: number) {
  let total = 0
  for (let i = 0; i < count; i++) {
    const result = await run(i)
    if (result._tag === 'Right') total += result.value
  }
  return total
}

async function report(
  name: string,
  count: number,
  expected: number,
  run: () => number | Promise<number>,
) {
  const samples = []
  for (let sample = -4; sample < 15; sample++) {
    const start = performance.now()
    const result = await run()
    const elapsed = performance.now() - start
    assert.equal(result, expected)
    if (sample >= 0) samples.push((elapsed * 1e6) / count)
  }
  console.log(name, samples.sort((a, b) => a - b)[7], 'ns/op')
}

const n = 120_000
for (const run of [decide, branch]) {
  await report(run.name, n, (65 * n) / 2, () => measure(run, n))
}
for (const run of [pair, tuple]) {
  await report(run.name, n, n * n, () =>
    measure((i) => {
      const result = run(i)
      return result._tag === 'Right' ? result.value[0]! + result.value[1]! : -1
    }, n),
  )
}
const m = 5_000
for (const run of [generator, direct]) {
  await report(run.name, m, (m * (m - 1)) / 2, () => scopes(run, m))
}
