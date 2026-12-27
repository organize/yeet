import { expect, expectTypeOf, it } from 'vitest'

import { cleanupFailed } from './async.ts'
import {
  acquire,
  all,
  attempt,
  capture,
  collect,
  either,
  firstOf,
  left,
  right,
  match,
  scoped,
  retry,
  validate,
  ensure,
  type AllFailed,
  type ChecksFailed,
  type Left,
  type Either,
  type Exit,
  type ExitError,
  type InferA,
  type InferE,
  type DelegablePromise,
  type Rejected,
  type ScopeSignal,
} from './index.ts'

it('accounts for a synchronous failure before an async operation starts', async () => {
  const failure = new Error('offline')
  function start(): Promise<Either<'Missing', number>> {
    throw failure
  }
  const job = capture(start)
  const batch = all([start])
  const partition = collect([start])
  const defect = { _tag: 'Rejected', cause: failure }
  expect(job).toEqual(left(defect))
  expect(batch).toEqual(left(defect))
  expect(partition).toEqual({ values: [], failures: [left(defect)] })
  expectTypeOf<InferA<typeof job>>().toEqualTypeOf<number>()
  expectTypeOf<InferE<typeof job>>().toEqualTypeOf<Rejected | 'Missing'>()
  expectTypeOf<InferA<typeof batch>>().toEqualTypeOf<[number]>()
  expectTypeOf<InferA<ReturnType<typeof start>>>().toEqualTypeOf<number>()
  expectTypeOf<InferE<ReturnType<typeof start>>>().toEqualTypeOf<'Missing'>()
  const nested = right(Promise.resolve(1))
  expectTypeOf<InferA<typeof nested>>().toEqualTypeOf<Promise<number>>()
  expect(
    await either(async function* () {
      return yield* job
    }),
  ).toBe(job)
})

it('shares eager work and maps only defects, with the same policy as lazy attempts', async () => {
  let runs = 0
  const start = () => ++runs
  const eager = capture(start)
  const lazy = attempt(start)
  expect(runs).toBe(1)
  const result = await either(async function* () {
    return [yield* eager, yield* eager, yield* lazy, yield* lazy]
  })
  expect(result).toEqual(right([1, 1, 2, 3]))
  const classify = (cause: unknown) => ({ _tag: 'Offline', cause }) as const
  expect(
    capture(() => {
      throw 1
    }, classify),
  ).toEqual(left(classify(1)))
  const pending = capture(Promise.reject(2), classify)
  expectTypeOf(pending).toEqualTypeOf<
    DelegablePromise<Either<ReturnType<typeof classify> | Rejected, never>>
  >()
  expect(await pending).toEqual(left(classify(2)))
  const miss = left({ _tag: 'Missing' })
  expect(await capture(Promise.resolve(miss), classify)).toBe(miss)
  expect(
    await capture(Promise.reject(1), () => {
      throw 2
    }),
  ).toEqual(left({ _tag: 'Rejected', cause: 2 }))
  // oxlint-disable-next-line unicorn/no-thenable -- exercise a hostile foreign getter.
  const hostile = Object.defineProperty({}, 'then', {
    get() {
      throw 3
    },
  }) as PromiseLike<number>
  const mapped = capture(hostile, classify)
  expect(mapped).toBeInstanceOf(Promise)
  expect(await mapped).toEqual(left(classify(3)))
})

it('retries a clean body failure but never repeats a sale after release failed with the same tag', async () => {
  const busy = { _tag: 'Busy' } as const
  for (const nested of [false, true]) {
    let sales = 0
    async function* sale() {
      yield* acquire(() => 1, { release: () => left(busy) })
      sales++
      return sales
    }
    const result = await retry(
      // @ts-expect-error Busy occurs only in cleanup. Exercise untyped policy too.
      { attempts: 3, on: ['Busy'] },
      async function* (s) {
        if (nested) return yield* s.fork(sale)
        return yield* sale()
      },
    )
    expect(result).toEqual(left(cleanupFailed([busy])))
    expect(sales).toBe(1)
  }
  let calls = 0
  const success = await retry(
    { attempts: 2, on: ['Busy'] },
    async function* () {
      if (++calls === 1) return yield* left(busy)
      return calls
    },
  )
  expect(success).toEqual(right(2))
})

it('matches ordered failures and checks without inventing a validation schema', async () => {
  const valid = validate(function* (check) {
    yield* check(ensure(false, () => ({ _tag: 'Missing' })))
    yield* check(left({ _tag: 'Denied' }))
    return 42
  })
  expectTypeOf(valid).toEqualTypeOf<
    Either<
      ChecksFailed<
        Rejected | { readonly _tag: 'Missing' } | { readonly _tag: 'Denied' }
      >,
      number
    >
  >()
  expect(
    match(valid, {
      Right: (n) => n,
      ChecksFailed: ({ errors }) => errors.map((e) => e._tag),
    }),
  ).toEqual(['Missing', 'Denied'])
  const fallback = firstOf(function* () {
    yield left('a')
    yield left('b')
  })
  expect(
    match(fallback, {
      Right: () => [],
      Suppressed: () => [],
      AllFailed: (e) => e.errors,
    }),
  ).toEqual(['a', 'b'])
  let attempts = 0
  async function* lookup(s: ScopeSignal) {
    attempts++
    return yield* s.forkFirst([() => left('a'), () => left('b')])
  }
  const result = await retry(
    {
      attempts: 2,
      // @ts-expect-error an aggregate may include defects and failed releases
      on: ['AllFailed'],
    },
    lookup,
  )
  expectTypeOf(result).toEqualTypeOf<
    Exit<AllFailed<[ExitError<'a'>, ExitError<'b'>]>, never>
  >()
  expect(attempts).toBe(1)
  expect(result).toEqual(left({ _tag: 'AllFailed', errors: ['a', 'b'] }))
})

it('drives generator consumers in the owning child and preserves typed cleanup', async () => {
  const events: string[] = []
  const flush = { _tag: 'Flush' } as const
  const invalid = { _tag: 'Invalid' } as const
  async function* source() {
    yield 1
    yield 2
  }
  const result = await scoped(async function* (s) {
    return yield* s.broadcast(
      source,
      {
        async *store(items, child) {
          expectTypeOf(items).toEqualTypeOf<AsyncIterable<1 | 2>>()
          expectTypeOf(child).toEqualTypeOf<ScopeSignal>()
          yield* acquire(() => 1, {
            release: () => {
              events.push('close')
              return left(flush)
            },
          })
          try {
            for await (const item of items) events.push(String(item))
            return yield* left(invalid)
          } finally {
            events.push('finally')
          }
        },
        count: () => 2,
      },
      { maxLag: 1 },
    )
  })
  expectTypeOf(result).toEqualTypeOf<
    Exit<
      typeof invalid,
      { store: never; count: number },
      unknown,
      unknown,
      typeof flush
    >
  >()
  expect(result).toEqual(
    left({
      _tag: 'Suppressed',
      error: invalid,
      suppressed: [{ cause: flush }],
    }),
  )
  expect(events).toEqual(['1', '2', 'finally', 'close'])
})

it('joins a cancelled generator reader and releases its resources', async () => {
  const started = Promise.withResolvers<void>()
  const controller = new AbortController()
  const events: string[] = []
  const result = scoped(controller.signal, async function* (s) {
    return yield* s.broadcast(
      async function* (signal) {
        yield 1
        if (!signal.aborted) {
          await new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true }),
          )
        }
      },
      {
        async *reader(items) {
          yield* acquire(
            () => 1,
            () => {
              events.push('released')
            },
          )
          try {
            for await (const item of items) {
              events.push(String(item))
              started.resolve()
            }
          } finally {
            events.push('finished')
          }
        },
      },
      { maxLag: 1 },
    )
  })
  await started.promise
  controller.abort('stop')
  expect(await result).toEqual(left({ _tag: 'Aborted', reason: 'stop' }))
  expect(events).toEqual(['1', 'finished', 'released'])
})

it('collects independent work concurrently and partitions by input order', async () => {
  const first = Promise.withResolvers<Either<'a', number>>()
  const started: number[] = []
  const batch = collect([
    async () => {
      started.push(1)
      return first.promise
    },
    async () => {
      started.push(2)
      return left('b')
    },
    right(1),
    Promise.resolve(right(2)),
  ])
  expectTypeOf(batch).toEqualTypeOf<
    Promise<{
      failures: (Left<'a'> | Left<'b'> | Left<Rejected>)[]
      values: number[]
    }>
  >()
  expect(started).toEqual([1, 2])
  first.resolve(left('a'))
  expect(await batch).toEqual(
    collect(function* () {
      yield left('a')
      yield left('b')
      yield right(1)
      yield right(2)
    }),
  )
})
