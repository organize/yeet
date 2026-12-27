import { once } from 'node:events'
import { expect, expectTypeOf, it } from 'vitest'

import {
  acquire,
  spawn,
  attempt,
  ensure,
  forkEachStopped,
  left,
  rejected,
  right,
  scoped,
  siblingSettled,
  suppressed,
  type Exit,
  type ExitError,
  type AllFailed,
  type ForkEachIterator,
  type ScopeSignal,
} from './index.ts'

it('infers worker inputs, delegated errors and child failures', async () => {
  const events: string[] = []
  const report = await scoped(async function* (signal) {
    const jobs = signal.forkEach(
      [0, 1, 2, 3],
      { concurrency: 1 },
      async function* (item, worker, index) {
        expectTypeOf(item).toEqualTypeOf<number>()
        expectTypeOf(worker).toEqualTypeOf<ScopeSignal>()
        expectTypeOf(index).toEqualTypeOf<number>()

        const key = yield* acquire(
          () => index,
          (key) => {
            events.push(`close ${key}`)
          },
        )
        yield* ensure(item !== 0, () => 'Invalid' as const)
        if (item === 1) return yield* left('Missing')

        const handle = yield* spawn(async function* () {
          yield* ensure(item !== 2, () => 'LostLease' as const)
          return key
        })
        return yield* await handle.join()
      },
    )
    expectTypeOf(jobs).toEqualTypeOf<
      ForkEachIterator<number, 'Invalid' | 'Missing' | 'LostLease', number>
    >()

    const outcomes = []
    for await (const { result, index } of jobs) {
      expect(events.at(-1)).toBe(`close ${index}`)
      outcomes.push(result)
    }
    yield* right(undefined)
    return outcomes
  })
  expect(report).toEqual(
    right([left('Invalid'), left('Missing'), left('LostLease'), right(3)]),
  )
  expect(events).toHaveLength(4)
})

it('preserves tuple positions across ordinary and generator tasks', async () => {
  const report = await scoped(async function* (signal) {
    const tasks = [
      () => right(1 as const),
      async function* (child: ScopeSignal) {
        yield* ensure(!child.aborted, () => 'Stopped' as const)
        return 'ready' as const
      },
    ] as const
    const all = await signal.forkAll(tasks).join()
    expectTypeOf(all).toEqualTypeOf<Exit<'Stopped', [1, 'ready']>>()
    const first = await signal.forkFirst(tasks).join()
    expectTypeOf(first).toEqualTypeOf<
      Exit<AllFailed<[ExitError<never>, ExitError<'Stopped'>]>, 1 | 'ready'>
    >()
    const race = await signal.forkRace(tasks).join()
    expectTypeOf(race).toEqualTypeOf<Exit<'Stopped', 1 | 'ready'>>()
    return yield* all
  })
  expect(report).toEqual(right([1, 'ready']))
})

it('keeps fork failures local and propagates an unjoined generator spawn', async () => {
  const report = await scoped(async function* (signal) {
    const local = await signal
      .fork(async function* (child) {
        yield* ensure(child.aborted, () => 'Local' as const)
        return 1
      })
      .join()
    expectTypeOf(local).toEqualTypeOf<Exit<'Local', 1>>()
    expect(local).toEqual(left('Local'))
    expect(signal.aborted).toBe(false)

    yield* spawn(async function* () {
      yield* acquire(
        () => 1,
        () => {},
      )
      return yield* left('Fatal')
    })
    if (!signal.aborted) await once(signal, 'abort')
    return 'unreachable'
  })
  expectTypeOf(report).toEqualTypeOf<Exit<'Fatal', 'unreachable'>>()
  expect(report).toEqual(left('Fatal'))
})

it('releases a late acquisition exactly once before an early break finishes', async () => {
  const opening = Promise.withResolvers<void>()
  const events: string[] = []
  const report = await scoped(async function* (signal) {
    const jobs = signal.forkEach(
      [0, 1],
      { concurrency: 2 },
      async function* (id) {
        if (id === 0) {
          await opening.promise
          return 'first'
        }

        yield* acquire(
          async (owner) => {
            opening.resolve()
            await once(owner, 'abort')
            expect(owner.reason).toBe(forkEachStopped)
            return 'late'
          },
          async (handle) => {
            await Promise.resolve()
            events.push(handle)
          },
        )
        events.push('used')
        return 'second'
      },
    )

    for await (const { result } of jobs) {
      expect(yield* result).toBe('first')
      break
    }
    events.push('left loop')
  })
  expect(report).toEqual(right(undefined))
  expect(events).toEqual(['late', 'left loop'])
})

it('treats a stop during an attempt as cancellation and joins the losing worker', async () => {
  const ready = Promise.withResolvers<void>()
  const reasons: unknown[] = []
  const report = await scoped(async function* (signal) {
    return yield* signal.forkRace([
      async function* (worker) {
        ready.resolve()
        await once(worker, 'abort')
        reasons.push(worker.reason)
        yield* attempt(() => worker.throwIfAborted())
        return 'unreachable'
      },
      async () => {
        await ready.promise
        return right('winner')
      },
    ])
  })
  expectTypeOf(report).toEqualTypeOf<Exit<never, 'winner' | 'unreachable'>>()
  expect(report).toEqual(right('winner'))
  expect(reasons).toEqual([siblingSettled])
})

it('reports release failures in the same order as an explicit inner scope', async () => {
  async function* job() {
    for (const id of [1, 2]) {
      yield* acquire(
        () => id,
        (key) => {
          throw key
        },
      )
    }
    return yield* left('primary')
  }
  const report = await scoped(async function* (signal) {
    const original = await signal
      .fork(async (child) =>
        scoped(child, async function* () {
          return yield* job()
        }),
      )
      .join()
    const direct = await signal.fork(job).join()
    expect(direct).toEqual(original)
    return yield* direct
  })
  expect(report).toEqual(
    left(suppressed('primary', [rejected(1), rejected(2)])),
  )
})

it('keeps immediate outcomes and synchronous defects in launch order', async () => {
  const decline = () => left('declined')
  const defect = () => {
    throw 'broken'
  }
  const outcome = await scoped(async function* (scope) {
    const first = await scope.forkRace([decline, defect]).join()
    const second = await scope.forkRace([defect, decline]).join()
    yield* right(undefined)
    return [first, second]
  })
  expect(outcome).toEqual(
    right([
      left(suppressed('declined', [rejected('broken')])),
      left(rejected('broken')),
    ]),
  )
})
