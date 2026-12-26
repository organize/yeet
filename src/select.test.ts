// Scoped callbacks use generator syntax even when they only consume plain values.
/* oxlint-disable require-yield */
import * as fc from 'fast-check'
import { setImmediate, setTimeout } from 'node:timers/promises'
import { expect, it } from 'vitest'

import {
  aborted,
  rejected,
  type Aborted,
  type Exit,
  type Rejected,
} from './async.ts'
import { scoped } from './combinators.ts'
import { type Either, left, right } from './either.ts'
import { acquire } from './index.ts'
import { checkProperty } from './property.test-helper.ts'

type Exact<A, B> =
  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false

it('narrows destructured tuples and leaves error policy to the consumer', async () => {
  async function* token(): AsyncGenerator<Either<'offline', string>> {
    yield left('offline')
    yield right('invoice')
  }
  async function* review(): AsyncGenerator<{ stop: boolean }> {
    yield { stop: true }
  }
  const events: string[] = []
  const result = await scoped(async function* (signal) {
    const sources: { token: typeof token; review?: typeof review } = {
      token,
      review,
    }
    for await (const [source, item] of signal.select(sources)) {
      switch (source) {
        case 'token': {
          const exact: Exact<typeof item, Either<'offline', string>> = true
          expect(exact).toBe(true)
          events.push(item._tag === 'Left' ? item.error : item.value)
          break
        }
        case 'review': {
          const exact: Exact<typeof item, { stop: boolean }> = true
          expect(exact).toBe(true)
          expect(item.stop).toBe(true)
          break
        }
        default:
          source satisfies never
      }
    }
  })
  expect(result._tag).toBe('Right')
  expect(events).toEqual(['offline', 'invoice'])
})

it('only opens on demand and retires exhausted inputs without returning twice', async () => {
  let opened = 0
  function empty() {
    opened++
    return {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            return { done: true as const, value: undefined }
          },
          async return() {
            throw new Error('returned an exhausted iterator')
          },
        }
      },
    }
  }
  const result = await scoped(async function* (signal) {
    const unused = signal.select({ empty })
    await unused[Symbol.asyncDispose]()
    expect(opened).toBe(0)
    expect((await signal.select({}).next()).done).toBe(true)
    const selection = signal.select({ empty })
    expect((await selection.next()).done).toBe(true)
    await selection[Symbol.asyncDispose]()
  })
  expect(result._tag).toBe('Right')
  expect(opened).toBe(1)
})

it('gives every ready source a bounded turn under generated arrival patterns', async () => {
  await checkProperty(
    'select-fairness',
    fc.property(
      fc.array(fc.integer({ min: 0, max: 12 }), { minLength: 2, maxLength: 7 }),
      async (arrivals) => {
        // The first reader keeps the consumer moving while the others arrive.
        const starts = [0, ...arrivals]
        const gates = starts.map(() => Promise.withResolvers<void>())
        const pulls = starts.map(() => 0)
        const delivered = starts.map(() => 0)
        const waited = starts.map(() => 0)
        const sources = Object.fromEntries(
          starts.map(
            (_, id) =>
              [
                id,
                async function* () {
                  await gates[id]!.promise
                  for (;;) yield ++pulls[id]!
                },
              ] as const,
          ),
        )
        const result = await scoped(async function* (signal) {
          const selection = signal.select(sources)
          for (let turn = 0; turn < 12 + starts.length * 3; turn++) {
            starts.forEach((start, id) => {
              if (start === turn) gates[id]!.resolve()
            })
            await setImmediate()
            const step = await selection.next()
            if (step.done) throw new Error('infinite source retired')
            const [key, value] = step.value
            const id = Number(key)
            expect(value).toBe(++delivered[id]!)
            for (const [i, start] of starts.entries()) {
              if (start > turn) continue
              waited[i] = i === id ? 0 : waited[i]! + 1
              expect(waited[i]).toBeLessThan(starts.length)
              expect(pulls[i]! - delivered[i]!).toBeLessThanOrEqual(1)
            }
          }
          // Scope exit owns even a partially consumed selector.
        })
        expect(result._tag).toBe('Right')
      },
    ),
  )
})

it('joins interrupted pulls and preserves cleanup failures across schedules', async () => {
  await checkProperty(
    'select-cleanup',
    fc.property(
      fc.scheduler(),
      fc.array(fc.record({ read: fc.boolean(), close: fc.boolean() }), {
        minLength: 1,
        maxLength: 5,
      }),
      fc.boolean(),
      async (scheduler, defects, cancelParent) => {
        const parent = new AbortController()
        const entered = defects.map(() => Promise.withResolvers<void>())
        const closed: number[] = []
        const gate = async (label: string) =>
          await scheduler.schedule(Promise.resolve(), label)
        const sources = Object.fromEntries(
          defects.map(
            (defect, id) =>
              [
                id,
                (child: AbortSignal) => ({
                  [Symbol.asyncIterator]() {
                    let joined = false
                    return {
                      async next() {
                        const stop = Promise.withResolvers<void>()
                        child.addEventListener('abort', () => stop.resolve(), {
                          once: true,
                        })
                        entered[id]!.resolve()
                        await stop.promise
                        await gate(`finish pull ${id}`)
                        joined = true
                        if (defect.read) throw new Error(`pull ${id}`)
                        throw child.reason
                      },
                      async return() {
                        expect(joined && child.aborted).toBe(true)
                        await gate(`close ${id}`)
                        closed.push(id)
                        if (defect.close) throw new Error(`disposer ${id}`)
                        return { done: true as const, value: undefined }
                      },
                    }
                  },
                }),
              ] as const,
          ),
        )
        const run = scoped(parent.signal, async function* (signal) {
          const selection = signal.select(sources)
          const pending = selection.next()
          await Promise.all(entered.map(async (e) => await e.promise))
          if (cancelParent) parent.abort('editor')
          else await selection[Symbol.asyncDispose]()
          expect((await pending).done).toBe(true)
          await selection[Symbol.asyncDispose]()
          return 'stopped'
        })
        const outcome = await scheduler.waitFor(run)
        expect(closed.toSorted((a, b) => a - b)).toEqual(
          defects.map((_, id) => id),
        )
        const errors: (Aborted | Rejected)[] = defects.flatMap((defect, id) => [
          ...(defect.read ? [rejected(new Error(`pull ${id}`))] : []),
          ...(defect.close ? [rejected(new Error(`disposer ${id}`))] : []),
        ])
        if (cancelParent) errors.unshift(aborted('editor'))
        if (!errors.length)
          expect(outcome).toMatchObject({ _tag: 'Right', value: 'stopped' })
        else
          expect(outcome).toMatchObject({
            _tag: 'Left',
            error: !cancelParent
              ? {
                  _tag: 'CleanupFailed',
                  failures: errors.map((cause) => ({ cause })),
                }
              : errors.length === 1
                ? errors[0]
                : {
                    _tag: 'Suppressed',
                    error: errors[0],
                    suppressed: errors.slice(1).map((cause) => ({ cause })),
                  },
          })
      },
    ),
  )
})

it.each(['factory', 'read'] as const)(
  'keeps a %s defect primary while closing peers',
  async (where) => {
    const cleaned: string[] = []
    const result = await scoped(async function* (signal) {
      yield* acquire(
        () => right('desk'),
        () => {
          cleaned.push('desk')
        },
      )
      const selection = signal.select({
        peer: (child) => ({
          [Symbol.asyncIterator]() {
            return {
              async next() {
                return { done: false as const, value: 1 }
              },
              async return() {
                expect(child.aborted).toBe(true)
                cleaned.push('peer')
                throw new Error('paper jam')
              },
            }
          },
        }),
        broken: () => {
          if (where === 'factory') throw new Error('ink')
          return {
            async *[Symbol.asyncIterator]() {
              throw new Error('ink')
            },
          }
        },
      })
      for await (const _event of selection) {
        /* drain */
      }
    })
    expect(result).toMatchObject({
      _tag: 'Left',
      error: {
        _tag: 'Suppressed',
        error: rejected(new Error('ink')),
        suppressed: [{ cause: rejected(new Error('paper jam')) }],
      },
    })
    expect(cleaned).toEqual(['peer', 'desk'])
  },
)

it('closes a pending Node timer when the reviewer breaks the loop', async () => {
  let closed = false
  const result = await scoped(async function* (signal) {
    for await (const [source] of signal.select({
      token: async function* (child) {
        try {
          yield await setTimeout(60_000, 'draft', { signal: child })
        } finally {
          closed = true
        }
      },
      review: async function* () {
        yield 'stop'
      },
    })) {
      expect(source).toBe('review')
      break
    }
    expect(closed).toBe(true)
    return 'stopped'
  })
  expect(result).toMatchObject({ _tag: 'Right', value: 'stopped' })
})

it('keeps returned tuples stable when concurrent pulls reuse a ready reader', async () => {
  const outcome = await scoped(async function* (signal) {
    const selection = signal.select({
      token: async function* () {
        yield 1
        yield 2
      },
      review: async function* () {
        yield 'stop'
      },
    })
    const steps = await Promise.all(
      Array.from({ length: 4 }, async () => await selection.next()),
    )
    expect(steps.map((step) => step.value)).toEqual([
      ['token', 1],
      ['review', 'stop'],
      ['token', 2],
      undefined,
    ])
    expect(steps[3]?.done).toBe(true)
  })
  expect(outcome._tag).toBe('Right')
})

it('includes scope failures when the body only consumes a selector', async () => {
  const cause = new Error('offline')
  const result = await scoped(async function* (signal) {
    for await (const [, item] of signal.select({
      async *feed(): AsyncGenerator<number> {
        throw cause
      },
    }))
      return item
    return 0
  })
  const exact: Exact<typeof result, Exit<never, number>> = true
  expect(exact).toBe(true)
  expect(result).toMatchObject({ _tag: 'Left', error: rejected(cause) })
})
