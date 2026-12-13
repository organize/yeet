import assert from 'node:assert/strict'

import { deadline, left, recover, retry, right } from '../src/index.ts'

// The receipt service can lend us one connection at a time. A busy
// replica costs one attempt. A missing receipt sends us to the cache.
let open = false
let calls = 0
const result = await deadline({ ms: 1000 }, async function* ({ signal }) {
  return yield* await retry(
    { signal, attempts: 3, on: ['Busy'], backoffMs: 5 },
    async function* ({ signal: attempt }) {
      const connection = yield* attempt.acquire(
        () => {
          assert.equal(open, false)
          open = true
          return ++calls
        },
        () => {
          open = false
        },
      )
      if (connection === 1) return left({ _tag: 'Busy' })
      return left({ _tag: 'Missing', id: 17 })
    },
  )
})

const receipt = recover(result, {
  Missing: ({ id }) => right({ id, source: 'cache' }),
})
assert.equal(open, false)
assert.equal(calls, 2)
assert.deepEqual(receipt, right({ id: 17, source: 'cache' }))
