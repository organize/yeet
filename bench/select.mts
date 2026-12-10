import assert from 'node:assert/strict'
import { createHook } from 'node:async_hooks'

import { either } from '../src/combinators.ts'

const items = 16_384
const countPromises = process.argv.includes('--promises')

for (const [width, staggered] of [
  [1, false],
  [8, false],
  [64, false],
  [8, true],
] as const) {
  const sources = Object.fromEntries(
    Array.from(
      { length: width },
      (_, index) =>
        [
          index,
          async function* () {
            for (let i = 0; i < items / width; i++) {
              if (staggered && (index + i) % 4 === 0) await Promise.resolve()
              yield i
            }
          },
        ] as const,
    ),
  )

  async function drain() {
    // oxlint-disable-next-line require-yield
    const result = await either(async function* ({ signal }) {
      let count = 0
      for await (const _ of signal.select(sources)) count++
      return count
    })
    assert.equal(result._tag, 'Right')
    assert.equal(result.value, items)
  }

  for (let i = 0; i < 3; i++) await drain()
  const label = `${width} ${staggered ? 'staggered' : 'hot'}`
  if (countPromises) {
    let promises = 0
    const hook = createHook({
      init(_, type) {
        if (type === 'PROMISE') promises++
      },
    })
    hook.enable()
    try {
      await drain()
    } finally {
      hook.disable()
    }
    console.log(label, (promises / items).toFixed(2), 'promises/item')
  } else {
    const samples = []
    for (let i = 0; i < 9; i++) {
      const start = performance.now()
      await drain()
      samples.push((items * 1000) / (performance.now() - start))
    }
    console.log(label, Math.round(samples.sort((a, b) => a - b)[4]!), 'items/s')
  }
}
