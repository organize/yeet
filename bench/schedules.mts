import assert from 'node:assert/strict'

import { right, left } from '../src/either.ts'
import { checkSchedules, type Controls } from '../src/testing.ts'

const choices =
  (n: number) =>
  async ({ choose }: Controls) => {
    for (let i = 0; i < n; i++) await choose(0, 1)
  }
const gates = async ({ gate }: Controls) => {
  await Promise.all(Array.from({ length: 8 }, (_, i) => gate(String(i))))
}
function heap() {
  if (process.versions.bun) Bun.gc(true)
  else {
    assert.ok(globalThis.gc, 'Use node --expose-gc')
    globalThis.gc()
    globalThis.gc()
  }
  return process.memoryUsage().heapUsed
}

for (const [name, scenario, maxRuns, checkpoint] of [
  ['binary', choices(12), 4096, 2048],
  ['deep', choices(64), 1000, 1000],
  ['gates', gates, 1000, 1000],
] as const) {
  async function run(measure: boolean) {
    let count = 0
    let baseline = 0
    let delta = 0
    const t = performance.now()
    const result = await checkSchedules(
      scenario,
      () => {
        count++
        if (measure && count === 1) baseline = heap()
        if (measure && count === checkpoint) delta = heap() - baseline
        return right(undefined)
      },
      { maxRuns },
    )
    const elapsed = performance.now() - t
    assert.equal(count, maxRuns)
    assert.deepEqual(
      result,
      name === 'binary'
        ? right({ runs: maxRuns })
        : left({ _tag: 'Limit', runs: maxRuns }),
    )
    return measure ? delta : elapsed
  }
  await run(false)
  const bytes = await run(true)
  const ms = await run(false)
  console.log(name, bytes, ms.toFixed(2))
}
