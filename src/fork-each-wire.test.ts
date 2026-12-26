import { once } from 'node:events'
import { expect, it } from 'vitest'
import { z } from 'zod'

import { acquire, scoped, left, right } from './index.ts'
import { exitSchema, parse } from './schema.ts'
import { ndjson } from './stream.ts'

it('round trips a stopped batch with a sibling rollback defect after a recoverable parse error', async () => {
  const opened = Promise.withResolvers<void>()
  const approved: string[] = []
  const malformed: number[] = []
  const rollback = { _tag: 'RollbackFailed', claim: 'gpu' }
  const stop = { _tag: 'LiveDemoDetected', claim: 'demo' }
  let read = 0
  let closed = false
  async function* feed() {
    try {
      for (const line of [
        '"lunch"',
        '{',
        '"gpu"',
        '"demo"',
        ...Array<string>(40).fill('"late"'),
      ]) {
        read++
        yield Buffer.from(`${line}\n`)
      }
    } finally {
      closed = true
    }
  }
  const result = await scoped(async function* (owner) {
    for await (const { result, index } of owner.forkEach(
      ndjson(feed()),
      { concurrency: 2 },
      async function* (row, child) {
        const claim = yield* row
        if (claim === 'gpu') {
          yield* acquire(
            () => claim,
            () => {
              throw rollback
            },
          )
          opened.resolve()
          await once(child, 'abort')
        }
        if (claim === 'demo') {
          await opened.promise
          return yield* left(stop)
        }
        return String(claim)
      },
    )) {
      if (result._tag === 'Left' && result.error._tag === 'ParseError')
        malformed.push(index)
      else approved.push(yield* result)
    }
  })
  expect(approved).toEqual(['lunch'])
  expect(malformed).toEqual([1])
  expect(closed).toBe(true)
  expect(read).toBeLessThan(44)
  const schema = exitSchema({
    error: z.object({ _tag: z.literal('LiveDemoDetected'), claim: z.string() }),
    cause: z.object({ _tag: z.literal('RollbackFailed'), claim: z.string() }),
  })
  const decoded = await parse(schema, JSON.parse(JSON.stringify(result)))
  expect(decoded).toEqual(
    right(
      left({
        _tag: 'Suppressed',
        error: stop,
        suppressed: [{ cause: { _tag: 'Rejected', cause: rollback } }],
      }),
    ),
  )
})
