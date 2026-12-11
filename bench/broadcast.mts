import assert from 'node:assert/strict'

import { either } from '../src/combinators.ts'

const stress = process.argv.includes('--stress')
const items = stress ? 1_000_000 : 65_536
const scenarios = stress
  ? ([[32, 32_768, true]] as const)
  : ([
      [1, 1, false],
      [4, 2, false],
      [4, 32_768, true],
    ] as const)
for (const [width, maxLag, stall] of scenarios) {
  async function drain() {
    const resume = Promise.withResolvers<void>()
    async function* source() {
      for (let i = 0; i < items; i++) {
        if (i + 1 === maxLag) resume.resolve()
        yield i
      }
    }
    const consumers = Object.fromEntries(
      Array.from(
        { length: width },
        (_, index) =>
          [
            index,
            async (chunks: AsyncIterable<number>) => {
              if (stall && index === 0) await resume.promise
              let sum = 0
              for await (const chunk of chunks) sum += chunk
              return sum
            },
          ] as const,
      ),
    )
    const result = await either(async function* ({ signal }) {
      return yield* await signal.broadcast(source, consumers, { maxLag })
    })
    assert.equal(result._tag, 'Right')
    assert.deepEqual(
      Object.values(result.value),
      Array(width).fill((items * (items - 1)) / 2),
    )
  }
  if (stress) {
    await drain()
    console.log(`Verified ${width * items} deliveries by consumer checksum`)
    continue
  }
  for (let i = 0; i < 2; i++) await drain()
  const rates = []
  for (let i = 0; i < 7; i++) {
    const start = performance.now()
    await drain()
    rates.push(Math.round((items * 1000) / (performance.now() - start)))
  }
  console.log({
    width,
    maxLag,
    stall,
    medianSourceItemsPerSecond: rates.sort((a, b) => a - b)[3],
  })
}
