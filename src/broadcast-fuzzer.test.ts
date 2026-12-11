import * as fc from 'fast-check'
import { expect, it } from 'vitest'

import { either } from './combinators.ts'
import { left } from './either.ts'
import { checkProperty } from './property.test-helper.ts'

it('delivers ordered prefixes and bounds lag across consumer schedules', async () => {
  await checkProperty(
    'broadcast-delivery',
    fc.asyncProperty(
      fc.scheduler(),
      fc.integer({ min: 1, max: 6 }),
      fc.integer({ min: 0, max: 24 }),
      fc.array(fc.integer({ min: 0, max: 25 }), { minLength: 1, maxLength: 6 }),
      async (scheduler, maxLag, size, limits) => {
        const counts = limits.map(() => 0)
        let pulls = 0
        let opens = 0
        let closes = 0
        const gate = async (label: string) =>
          await scheduler.schedule(Promise.resolve(), label)
        async function* source() {
          opens++
          try {
            while (pulls < size) {
              await gate('source pull')
              for (const [id, consumed] of counts.entries()) {
                if (consumed < limits[id]!)
                  expect(pulls - consumed).toBeLessThan(maxLag)
              }
              yield ++pulls
            }
          } finally {
            closes++
          }
        }
        const consumers = Object.fromEntries(
          limits.map(
            (limit, id) =>
              [
                id,
                async (items: AsyncIterable<number>) => {
                  if (limit === 0) return 0
                  await gate(`start ${id}`)
                  for await (const item of items) {
                    expect(item).toBe(++counts[id]!)
                    if (item === limit) break
                    await gate(`read ${id}`)
                  }
                  return counts[id]
                },
              ] as const,
          ),
        )
        const result = await scheduler.waitFor(
          either(async function* ({ signal }) {
            return yield* await signal.broadcast(source, consumers, { maxLag })
          }),
        )
        expect(result._tag === 'Right' && Object.values(result.value)).toEqual(
          limits.map((limit) => Math.min(size, limit)),
        )
        expect(opens).toBeLessThanOrEqual(1)
        expect(closes).toBe(opens)
      },
    ),
  )
}, 60_000)

const cleanup = fc.asyncProperty(
  fc.scheduler(),
  fc.boolean(),
  fc.boolean(),
  fc.boolean(),
  fc.boolean(),
  async (scheduler, parentStops, pullFails, rollbackFails, closeFails) => {
    const parent = new AbortController()
    const entered = Promise.withResolvers<void>()
    let joined = false
    let released = 0
    let rolledBack = 0
    const gate = async (label: string) =>
      await scheduler.schedule(Promise.resolve(), label)
    const job = either(parent.signal, async function* ({ signal }) {
      return yield* await signal.broadcast(
        (child) => ({
          [Symbol.asyncIterator]() {
            return {
              async next(): Promise<IteratorResult<number>> {
                entered.resolve()
                await new Promise<void>((resolve) =>
                  child.addEventListener('abort', () => resolve(), {
                    once: true,
                  }),
                )
                await gate('join pull')
                joined = true
                if (pullFails) throw new Error('pull')
                throw child.reason
              },
              async return(): Promise<IteratorResult<number>> {
                expect(joined).toBe(true)
                await gate('release input')
                released++
                if (closeFails) throw new Error('close')
                return { done: true, value: undefined }
              },
            }
          },
        }),
        {
          async header() {
            await entered.promise
            await gate('decision')
            if (parentStops) parent.abort('stop')
            return left('invalid' as const)
          },
          async storage(_, child) {
            await new Promise<void>((resolve) =>
              child.addEventListener('abort', () => resolve(), {
                once: true,
              }),
            )
            await gate('rollback')
            rolledBack++
            if (rollbackFails) throw new Error('rollback')
          },
        },
        { maxLag: 1 },
      )
    })
    const outcome = await scheduler.waitFor(job)
    const primary = parentStops
      ? { _tag: 'Aborted', reason: 'stop' }
      : 'invalid'
    const defects = [
      pullFails && 'pull',
      rollbackFails && 'rollback',
      closeFails && 'close',
    ]
      .filter((name): name is string => typeof name === 'string')
      .sort((a, b) => a.localeCompare(b))
    const error = outcome._tag === 'Left' && outcome.error
    if (defects.length) {
      expect(
        error &&
          typeof error === 'object' &&
          error._tag === 'Suppressed' &&
          error.error,
      ).toEqual(primary)
      if (error && typeof error === 'object' && error._tag === 'Suppressed')
        expect(
          error.suppressed
            .map((e) => (e.cause as Error).message)
            .sort((a, b) => a.localeCompare(b)),
        ).toEqual(defects)
    } else expect(error).toEqual(primary)
    expect([released, rolledBack]).toEqual([1, 1])
  },
)

it('joins a pending pull and preserves defects across shutdown schedules', async () => {
  await checkProperty('broadcast-cleanup', cleanup)
}, 60_000)

it('replays the duplicated rollback regression', async () => {
  await checkProperty('broadcast-cleanup-regression', cleanup, {
    seed: 123,
    path: '1',
  })
})
