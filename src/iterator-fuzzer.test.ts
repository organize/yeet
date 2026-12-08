import * as fc from 'fast-check'
import { expect, it } from 'vitest'

import { checkProperty } from './property.test-helper.ts'
import { chunks } from './stream.ts'

it('unwinds nested iterators exactly once on break, read failure, or exhaustion', async () => {
  await checkProperty(
    'nested-iterators',
    fc.asyncProperty(
      fc.record({
        length: fc.nat(8),
        stopAfter: fc.integer({ min: 1, max: 10 }),
        failAt: fc.option(fc.nat(8)),
        closeFails: fc.boolean(),
        depth: fc.integer({ min: 1, max: 4 }),
      }),
      async ({ length, stopAfter, failAt, closeFails, depth }) => {
        const events: number[] = []
        const values: unknown[] = []
        let reads = 0
        const source: AsyncIterable<Uint8Array> = {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                const index = reads++
                if (index === failAt) throw new Error('pull')
                return index < length
                  ? { done: false, value: Uint8Array.of(index) }
                  : { done: true, value: undefined }
              },
              async return() {
                events.push(0)
                if (closeFails) throw new Error('close')
                return { done: true, value: undefined }
              },
            }
          },
        }
        async function* nested(level: number): ReturnType<typeof chunks> {
          try {
            yield* level === 1 ? chunks(source) : nested(level - 1)
          } finally {
            events.push(level)
          }
        }
        let failure: unknown
        try {
          for await (const item of nested(depth)) {
            values.push(item._tag === 'Left' ? item.error._tag : item.value[0])
            if (values.length === stopAfter) break
          }
        } catch (error) {
          failure = error
        }
        const count = Math.min(length, stopAfter, failAt ?? Infinity)
        const expected: unknown[] = Array.from({ length: count }, (_, i) => i)
        if (count < stopAfter && count === failAt)
          expected.push('StreamReadError')
        expect(values).toEqual(expected)
        expect(reads).toBe(count + Number(count < stopAfter))
        expect(events).toEqual(Array.from({ length: depth + 1 }, (_, i) => i))
        if (closeFails) expect(failure).toEqual(new Error('close'))
        else expect(failure).toBeUndefined()
      },
    ),
  )
})
