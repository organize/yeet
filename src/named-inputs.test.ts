import { expect, expectTypeOf, it } from 'vitest'

import { createTrace, named } from './diagnostics.ts'
import {
  acquire,
  all,
  left,
  right,
  scoped,
  type Either,
  type OutcomePromise,
  type Exit,
  type Rejected,
  type ScopeSignal,
  type Suppressed,
} from './index.ts'

it('preserves independent types, symbols, and key order across named joins', async () => {
  const token = Symbol('key')
  const sync = all({ id: right(1), [token]: () => right('value') })
  expectTypeOf(sync).toEqualTypeOf<
    Either<Rejected, { id: number; [token]: string }>
  >()
  expect(sync).toEqual(right({ id: 1, [token]: 'value' }))
  expect(all({})).toEqual(right({}))
  const pending = Promise.withResolvers<Either<'Missing', number>>()
  const batch = all({
    first: pending.promise,
    second: () => right('ok'),
    last: Promise.resolve(right(false)),
  })
  expectTypeOf(batch).toEqualTypeOf<
    OutcomePromise<
      Either<
        Rejected | 'Missing' | Suppressed<'Missing' | Rejected, Rejected>,
        { first: number; second: string; last: boolean }
      >
    >
  >()
  pending.resolve(right(1))
  const result = await batch
  expect(result).toEqual(right({ first: 1, second: 'ok', last: false }))
  const joined = await scoped(async function* (s) {
    const tasks = s.forkAll({
      id: async (child) => {
        expectTypeOf(child).toEqualTypeOf<ScopeSignal>()
        return pending.promise
      },
      [token]: async function* (child) {
        expectTypeOf(child).toEqualTypeOf<ScopeSignal>()
        return yield* right('value')
      },
    })
    expectTypeOf(tasks.join()).toEqualTypeOf<
      OutcomePromise<Exit<'Missing', { id: number; [token]: string }>>
    >()
    return yield* tasks
  })
  expect(joined).toEqual(sync)
})

it('observes every named input but chooses the first failure in key order', async () => {
  const first = Promise.withResolvers<Either<'earlier', never>>()
  const failure = left('earlier')
  const result = all({
    a: first.promise,
    b: Promise.reject('later'),
    c: left('last'),
  })
  first.resolve(failure)
  expect(await result).toBe(failure)
  const cause = new Error('inaccessible')
  const broken = {
    get a(): never {
      throw cause
    },
    b: right(2),
  }
  expect(all(broken)).toEqual(left({ _tag: 'Rejected', cause }))
  const proxy = new Proxy(
    {},
    {
      ownKeys() {
        throw cause
      },
    },
  )
  expect(all(proxy)).toEqual(left({ _tag: 'Rejected', cause }))
})

it('labels tasks by key, respects explicit labels, and creates safe own properties', async () => {
  const trace = createTrace()
  const observed = await scoped(trace.signal, async function* (s) {
    const empty = yield* s.forkAll({})
    expect(empty).toEqual({})
    const tasks = {
      ['__proto__']: () => right('safe'),
      second: named('custom', () => right(2)),
    }
    Object.defineProperty(tasks, 'hidden', { value: () => left('bad') })
    return yield* s.forkAll(tasks)
  })
  if (observed._tag === 'Left') throw new Error('expected success')
  expect(Object.keys(observed.value)).toEqual(['__proto__', 'second'])
  expect(Object.getPrototypeOf(observed.value)).toBe(Object.prototype)
  expect(observed.value['__proto__']).toBe('safe')
  const starts = trace
    .snapshot()
    .events.filter((e) => e.kind === 'forkAll' && e.phase === 'start')
  expect(starts.map((e) => e.label)).toEqual(['__proto__', 'custom'])
})

it('cancels named siblings and joins typed cleanup before returning the failure', async () => {
  const started = Promise.withResolvers<void>()
  const failed = { _tag: 'Offline' } as const
  const flush = { _tag: 'FlushFailed' } as const
  const events: string[] = []
  const result = await scoped(async function* (s) {
    return yield* s.forkAll({
      worker: async function* (child) {
        yield* acquire(() => 1, {
          release: () => {
            events.push('release')
            return left(flush)
          },
        })
        const stopped = new Promise<void>((resolve) =>
          child.addEventListener('abort', () => resolve()),
        )
        started.resolve()
        await stopped
        events.push('stopped')
        return 2
      },
      failing: async () => {
        await started.promise
        return left(failed)
      },
    })
  })
  expectTypeOf(result).toEqualTypeOf<
    Exit<
      typeof failed | typeof flush,
      { worker: number; failing: never },
      unknown,
      unknown,
      typeof flush
    >
  >()
  expect(result).toEqual(
    left({
      _tag: 'Suppressed',
      error: failed,
      suppressed: [{ _tag: 'Rejected', cause: flush }],
    }),
  )
  expect(events).toEqual(['stopped', 'release'])
})

it('joins already launched children if a later task getter fails', async () => {
  const cause = new Error('task unavailable')
  const events: string[] = []
  const result = await scoped(async function* (s) {
    return yield* s.forkAll({
      async first(child) {
        await new Promise<void>((resolve) =>
          child.addEventListener('abort', () => resolve()),
        )
        events.push('joined')
        return right(1)
      },
      get second(): never {
        throw cause
      },
    })
  })
  expect(result).toEqual(left({ _tag: 'Rejected', cause }))
  expect(events).toEqual(['joined'])
})

it('retains the failure union when alternative task records have no shared key', async () => {
  const directory = { user: () => left('Missing') }
  const ledger = { balance: () => left('Denied') }
  function select(useDirectory: boolean) {
    return useDirectory ? directory : ledger
  }
  type Failures = 'Missing' | 'Denied'
  type Values = { user: never } | { balance: never }
  for (const enabled of [true, false]) {
    const tasks = select(enabled)
    const result = all(tasks)
    expectTypeOf(result).toEqualTypeOf<Either<Failures | Rejected, Values>>()
    const joined = await scoped(async function* (owner) {
      return yield* owner.forkAll(tasks)
    })
    expectTypeOf(joined).toEqualTypeOf<Exit<Failures, Values>>()
    expect(joined).toEqual(result)
  }
})
