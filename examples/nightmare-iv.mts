import assert from 'node:assert/strict'
import { once } from 'node:events'

import { attempt, ensure, right, scoped } from '../src/index.ts'
import { sse } from '../src/stream.ts'

// City Hall hired a model to write its own retraction. The wire service
// bills per token. Legal has approved exactly one word of the draft.
async function edition(mode: 'stop' | 'blackout' | 'recall' | 'stale') {
  const reviewed = Promise.withResolvers<void>()
  const closed: string[] = []
  const published: string[] = []
  const defects = [
    new Error('Ticker tape snapped'),
    new Error('Edition lock rusted'),
  ] as const
  let minted = 0
  let releaseCount = 0
  let reviewReads = 0
  let lateWrites = 0

  async function* token(signal: AbortSignal) {
    try {
      while (minted < 10_000) {
        minted++
        yield minted === 1 ? 'Oops.' : 'Furthermore,'
      }
    } finally {
      assert.ok(signal.aborted)
      closed.push('model')
    }
  }

  async function* review(signal: AbortSignal) {
    try {
      signal.addEventListener('abort', () => reviewed.resolve(), { once: true })
      await reviewed.promise
      if (signal.aborted) return
      reviewReads++
      yield sse(
        (async function* () {
          yield Buffer.from('event: editor\r\nid: ')
          yield Buffer.from(mode === 'stale' ? '16' : '17')
          yield Buffer.from(
            mode === 'recall'
              ? '\r\ndata: recall\r\n\r\n'
              : '\r\ndata: stop\r\n\r\n',
          )
        })(),
        { signal },
      )
      assert.fail('requested another command after the editor decided')
    } finally {
      assert.ok(signal.aborted)
      closed.push('reviewer')
    }
  }

  // This socket never produces a headline. Its outstanding read must settle
  // before the edition lock is released, even when the press itself fails.
  // oxlint-disable-next-line require-yield
  async function* ticker(signal: AbortSignal): AsyncGenerator<string> {
    try {
      await once(signal, 'abort')
      if (mode === 'recall') throw defects[0]
      throw signal.reason
    } finally {
      closed.push('ticker')
    }
  }

  const verdict = await scoped(async function* ({ signal, raise }) {
    const press = yield* signal.acquire(
      () => published,
      () => {
        releaseCount++
        assert.deepEqual([...closed].sort(), ['model', 'reviewer', 'ticker'])
        if (mode === 'recall') throw defects[1]
      },
    )

    for await (const [source, item] of signal.select({
      token,
      review,
      ticker,
    })) {
      switch (source) {
        case 'token': {
          yield* attempt(
            () => {
              if (releaseCount) lateWrites++
              if (mode === 'blackout') throw new Error('No power')
              press.push(item)
            },
            () => ({ _tag: 'PressOffline' }),
          )
          reviewed.resolve()
          break
        }
        case 'review': {
          // Hold publication until the fragmented command names this edition.
          for await (const packet of item) {
            const receipt = yield* packet
            yield* ensure(
              receipt.event === 'editor' && receipt.id === '17',
              () => ({ _tag: 'WrongEdition', id: receipt.id }),
            )
            if (receipt.data === 'recall')
              return raise({ _tag: 'Recall', edition: 17 })
            assert.equal(receipt.data, 'stop')
            return { command: receipt.data, draft: [...press] }
          }
          assert.fail('missing receipt')
        }
        case 'ticker':
          assert.fail(`unexpected headline: ${item}`)
      }
    }
    assert.fail('editor went missing')
  })

  assert.equal(releaseCount, 1)
  assert.equal(lateWrites, 0)
  assert.ok(minted <= 2, 'at most one extra token may be in flight')
  assert.deepEqual(closed.sort(), ['model', 'reviewer', 'ticker'])
  if (mode === 'blackout') {
    assert.equal(verdict._tag, 'Left')
    assert.deepEqual(verdict.error, { _tag: 'PressOffline' })
    assert.deepEqual(published, [])
  } else {
    assert.equal(reviewReads, 1)
    assert.deepEqual(published, ['Oops.'])
    if (mode === 'stop')
      assert.deepEqual(verdict, right({ command: 'stop', draft: ['Oops.'] }))
    else if (mode === 'stale') {
      assert.equal(verdict._tag, 'Left')
      assert.deepEqual(verdict.error, { _tag: 'WrongEdition', id: '16' })
    } else {
      assert.equal(verdict._tag, 'Left')
      assert.deepEqual(verdict.error, {
        _tag: 'Suppressed',
        error: { _tag: 'Recall', edition: 17 },
        suppressed: defects.map((cause) => ({ _tag: 'Rejected', cause })),
      })
    }
  }
}

await edition('stop')
await edition('recall')
await edition('blackout')
await edition('stale')
console.log(
  'The Reviewer Said Stop. City Hall retracts “Oops.” The ticker and the lock have filed separate complaints.',
)
