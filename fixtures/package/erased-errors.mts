// Intentionally fails compilation in scripts/test-package.ts.
import { type Either, left, right, scoped } from '@big-time/yeet'
import { recover } from '@big-time/yeet/flow'

async function* erased(row: Either<unknown, unknown>) {
  yield* row
  return yield* left({ _tag: 'WetGlue' })
}

await scoped(async function* (s) {
  const rows = [right(1), left({ _tag: 'Smudged' })]
  for await (const { result } of s.forkEach(rows, { concurrency: 1 }, erased)) {
    yield* recover(result, { Smudged: () => right(0), WetGlue: () => right(1) })
  }
})

const missing = { _tag: 'Missing', id: 1 }
await recover(Promise.resolve(left(missing)), { Missing: () => right(0) })
