import assert from 'node:assert/strict'

import { either, right } from '../src/index.ts'

// The model has plenty left to say. The reviewer has exactly one word.
const reviewed = Promise.withResolvers<void>()
const closed: string[] = []
let minted = 0

async function* token(signal: AbortSignal) {
  try {
    while (minted < 10_000) yield ++minted
  } finally {
    assert.ok(signal.aborted)
    closed.push('model')
  }
}

async function* review(signal: AbortSignal) {
  try {
    await reviewed.promise
    yield 'stop' as const
    assert.fail('requested another command after stop')
  } finally {
    assert.ok(signal.aborted)
    closed.push('reviewer')
  }
}

// oxlint-disable-next-line require-yield
const verdict = await either(async function* ({ signal }) {
  const draft: number[] = []
  for await (const [source, item] of signal.select({ token, review })) {
    switch (source) {
      case 'token':
        draft.push(item) // number
        reviewed.resolve()
        break
      case 'review':
        return { command: item, draft } // item: 'stop'
    }
  }
  assert.fail('reviewer went missing')
})

assert.equal(verdict._tag, 'Right')
assert.deepEqual(verdict, right({ command: 'stop', draft: [1] }))
assert.ok(minted <= 2, 'at most one extra token may be in flight')
assert.deepEqual(closed.sort(), ['model', 'reviewer'])
console.log('The Reviewer Said Stop. One token published. Both desks closed.')
