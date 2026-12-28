import { once } from 'node:events'
import { expect, expectTypeOf, it } from 'vitest'

import { createTrace } from './diagnostics.ts'
import {
  type Exit,
  type AllFailed,
  type ExitError,
  type ScopeSignal,
  acquire,
  aborted,
  cleanupFailed,
  deadline,
  left,
  rejected,
  retry,
  right,
  scoped,
  suppressed,
} from './index.ts'

it('infers both channels of a direct group, including an inline generator', async () => {
  const race = await scoped((s) =>
    s.forkRace([
      async function* (worker) {
        expectTypeOf(worker).toEqualTypeOf<ScopeSignal>()
        if (worker.aborted) return yield* left('stopped')
        return 'east'
      },
      async () => right('west'),
    ]),
  )
  expectTypeOf(race).toEqualTypeOf<Exit<'stopped', 'east' | 'west'>>()
  expect(race._tag).toBe('Right')
  const first = await scoped((s) =>
    s.forkFirst([() => left('missing'), () => right(2)]),
  )
  expectTypeOf(first).toEqualTypeOf<
    Exit<AllFailed<[ExitError<'missing'>, ExitError]>, 2>
  >()
  expect(first).toEqual(right(2))
  const all = await scoped((s) =>
    s.forkAll({
      count: () => right(2),
      region: async function* () {
        yield* right(undefined)
        return 'east'
      },
    }),
  )
  expectTypeOf(all).toEqualTypeOf<Exit<never, { count: 2; region: 'east' }>>()
  expect(all).toEqual(right({ count: 2, region: 'east' }))
})

it('awaits a promised success just like a delegated fork and captures rejection', async () => {
  const ok = await scoped((s) => s.fork(() => right(Promise.resolve(42))))
  expectTypeOf(ok).toEqualTypeOf<Exit<never, number>>()
  expect(ok).toEqual(right(42))
  const bad = await scoped((s) =>
    s.fork(() => right(Promise.reject('offline'))),
  )
  expect(bad).toEqual(left(rejected('offline')))
  expect(
    await scoped(() => {
      throw 'broken'
    }),
  ).toEqual(left(rejected('broken')))
})

it('skips the whole callback on prior cancellation', async () => {
  let opened = false
  const exit = await scoped(AbortSignal.abort('stop'), (s) => {
    opened = true
    return s.fork(() => right(1))
  })
  expect(opened).toBe(false)
  expect(exit).toEqual(left(aborted('stop')))
})

it('joins the cancelled child and reports its release once', async () => {
  const controller = new AbortController()
  const ready = Promise.withResolvers<void>()
  const pending = scoped(controller.signal, (s) =>
    s.fork(async function* (child) {
      yield* acquire(() => 1, { release: () => left('jam') })
      ready.resolve()
      await once(child, 'abort')
      return 42
    }),
  )
  await ready.promise
  controller.abort('stop')
  expect(await pending).toEqual(
    left(suppressed(aborted('stop'), [rejected('jam')])),
  )
})

it('keeps direct joins inside deadline and retry ownership', async () => {
  const busy = left({ _tag: 'Busy' })
  let calls = 0
  const exit = await retry(
    (s) =>
      s.fork(async function* () {
        if (++calls === 1) return yield* busy
        yield* acquire(() => 1, { release: () => busy })
        return 'done'
      }),
    { attempts: 3, on: ['Busy'] },
  )
  expect(calls).toBe(2)
  expect(exit).toEqual(left(cleanupFailed([busy.error])))
  expect(
    await deadline({ ms: 1000 }, (s) => s.fork(() => right('ok'))),
  ).toEqual(right('ok'))
})

it('keeps release order when callback registration promotes to a native stack', async () => {
  for (const traced of [false, true]) {
    const events: string[] = []
    const trace = createTrace()
    const result = await scoped(
      traced ? trace.signal : new AbortController().signal,
      (s) =>
        s.fork(async function* () {
          for (const id of [1, 2]) {
            yield* acquire(() => id, {
              release: (n) => {
                events.push(`release ${n}`)
                return left(n)
              },
            })
          }
          yield* acquire(() => ({
            [Symbol.dispose]() {
              events.push('dispose')
            },
          }))
          return yield* left('busy')
        }),
    )
    expect(events).toEqual(['dispose', 'release 2', 'release 1'])
    expect(result).toEqual(left(suppressed('busy', [1, 2])))
  }
})

it('preserves mutable containers passed to right', () => {
  const task = right({ items: [1] })
  task.value.items.push(2)
  expect(task.value.items).toEqual([1, 2])
})
