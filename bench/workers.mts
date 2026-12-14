import assert from 'node:assert/strict'
import { createHook } from 'node:async_hooks'

import { type ForkEachTask, right, scoped } from '../src/index.ts'

const inputs = Array.from({ length: 2048 }, (_, i) => i)
const expected = (inputs.length * (inputs.length + 1)) / 2
const workers = {
  ordinary: (item) => right(item + 1),
  generator: async function* (item) {
    return yield* right(item + 1)
  },
  // oxlint-disable-next-line typescript/promise-function-async
  nested: (item, child) =>
    scoped(child, async function* () {
      return yield* right(item + 1)
    }),
} satisfies Record<string, ForkEachTask<number, unknown, number>>

async function drain(worker: ForkEachTask<number, unknown, number>) {
  const outcome = await scoped(async function* (scope) {
    let total = 0
    for await (const { result } of scope.forkEach(
      inputs,
      { concurrency: 8 },
      worker,
    )) {
      total += yield* result
    }
    return total
  })
  assert.deepEqual(outcome, right(expected))
}

for (const [name, worker] of Object.entries(workers)) {
  for (let i = 0; i < 4; i++) await drain(worker)
  if (process.argv.includes('--promises')) {
    let promises = 0
    const hook = createHook({
      init(_, type) {
        if (type === 'PROMISE') promises++
      },
    })
    hook.enable()
    await drain(worker)
    hook.disable()
    console.log(name, promises, 'promises')
    continue
  }

  const samples = []
  for (let i = 0; i < 15; i++) {
    const start = performance.now()
    await drain(worker)
    samples.push(((performance.now() - start) * 1000) / inputs.length)
  }
  samples.sort((a, b) => a - b)
  console.log(name, samples[7], 'µs/item')
}
