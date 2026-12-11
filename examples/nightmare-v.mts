import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'

import { either, left, right } from '../src/index.ts'

async function run(rejectHeader: boolean) {
  let pulls = 0
  let closed = 0
  const pause = Promise.withResolvers<void>()
  async function* upload() {
    try {
      while (pulls < 10_000) yield ++pulls
    } finally {
      closed++
    }
  }

  const job = either(async function* ({ signal }) {
    return yield* await signal.broadcast(
      upload,
      {
        async format(chunks) {
          for await (const chunk of chunks) {
            assert.equal(chunk, 1)
            return rejectHeader
              ? left({ _tag: 'UnsupportedFormat' } as const)
              : ('PDF' as const)
          }
          throw new Error('Empty upload')
        },
        async digest(chunks) {
          let count = 0
          for await (const chunk of chunks) assert.equal(chunk, ++count)
          return count
        },
        async staged(chunks, child) {
          let count = 0
          if (rejectHeader)
            await new Promise<void>((resolve) =>
              child.addEventListener('abort', () => resolve(), {
                once: true,
              }),
            )
          else await pause.promise
          for await (const chunk of chunks) assert.equal(chunk, ++count)
          if (child.aborted) throw new Error('Rollback failed')
          return count
        },
      },
      { maxLag: 2 },
    )
  })
  if (!rejectHeader) {
    await setImmediate()
    assert.equal(pulls, 2)
    pause.resolve()
  }
  const outcome = await job
  assert.equal(closed, 1)
  return outcome
}

assert.deepEqual(
  await run(false),
  right({ format: 'PDF', digest: 10_000, staged: 10_000 }),
)
const failure = await run(true)
assert.equal(failure._tag, 'Left')
assert.equal(failure.error._tag, 'Suppressed')
assert.deepEqual(failure.error.error, { _tag: 'UnsupportedFormat' })
assert.deepEqual(
  failure.error.suppressed.map((error) => (error.cause as Error).message),
  ['Rollback failed'],
)
console.log('The Auditor Only Read the Header. Every chunk accounted for.')
