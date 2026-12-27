import { expect, expectTypeOf, it } from 'vitest'

import { cleanupFailed } from './async.ts'
import {
  acquire,
  all,
  collect,
  recover,
  left,
  right,
  scoped,
  type Either,
  type InferE,
  type ForkEachIterator,
  type Rejected,
  type Exit,
  type ExitError,
  type AllFailed,
  type ScopeSignal,
  type DelegablePromise,
  type Selected,
  type Collected,
} from './index.ts'

it('infers every sibling in a worker even after a nested group', async () => {
  async function* lease() {
    return yield* acquire(() => 1, { release: () => left({ _tag: 'Jam' }) })
  }
  const exit = await scoped(async function* (s) {
    const jobs = s.forkEach(
      [7],
      { concurrency: 1 },
      async function* (id, worker) {
        const [ticket, number] = yield* worker.forkAll([
          (child) =>
            child.forkFirst([() => left('missing'), () => right(id)]).join(),
          lease,
        ])
        expectTypeOf(number).toEqualTypeOf<1>()
        return [ticket, number] as const
      },
    )
    for await (const { result } of jobs) {
      type Jam = { readonly _tag: 'Jam' }
      expectTypeOf(result).toEqualTypeOf<
        Exit<
          AllFailed<[ExitError<'missing'>, ExitError<never>]>,
          readonly [number, 1],
          unknown,
          unknown,
          Jam
        >
      >()
      return yield* result
    }
    return
  })
  expect(exit).toEqual(left(cleanupFailed([{ _tag: 'Jam' }])))
})

it('accepts dynamic group selection without losing the tuple or race results', async () => {
  async function* use(s: ScopeSignal) {
    const tasks = [() => right(1), () => right('x')] as const
    function group(mode: 'forkAll' | 'forkFirst' | 'forkRace') {
      return s[mode](tasks)
    }
    const joined = yield* group('forkAll')
    expectTypeOf(joined).toEqualTypeOf<[1, 'x'] | 1 | 'x'>()
    const first = s.forkFirst([
      (child) => {
        expectTypeOf(child).toEqualTypeOf<ScopeSignal>()
        return left('empty')
      },
      () => right(1),
    ])
    expectTypeOf(first.join()).toEqualTypeOf<
      DelegablePromise<
        Exit<AllFailed<[ExitError<'empty'>, ExitError<never>]>, 1>
      >
    >()
    const won = yield* first
    return { joined, won }
  }
  expect(await scoped(use)).toEqual(right({ joined: [1, 'x'], won: 1 }))
})

it('preserves disjoint names in selected items and broadcast failures', async () => {
  async function* numbers() {
    yield 1
  }
  async function* strings() {
    yield 'x'
  }
  function sources(first: boolean) {
    return first ? { a: numbers } : { b: strings }
  }
  type Inputs = ReturnType<typeof sources>
  expectTypeOf<Selected<Inputs>>().toEqualTypeOf<
    readonly ['a', number] | readonly ['b', string]
  >()
  const a = { one: () => left('first') }
  const b = { two: () => left('second') }
  function select(first: boolean) {
    return first ? a : b
  }
  for (const first of [true, false]) {
    const result = await scoped(async function* (s) {
      return yield* s.broadcast(numbers, select(first), { maxLag: 1 })
    })
    expectTypeOf(result).toEqualTypeOf<
      Exit<'first' | 'second', { one: never } | { two: never }>
    >()
    expect(result).toEqual(left(first ? 'first' : 'second'))
  }
})

it('distinguishes possibly asynchronous batches from guaranteed promises', async () => {
  type E = Either<never, number>
  type Result = Either<Rejected, [number]>
  type Partition = Collected<E>
  function batch(value: E | Promise<E>) {
    return all([value])
  }
  function partition(value: E | Promise<E>) {
    return collect([() => value])
  }
  expectTypeOf(batch).returns.toEqualTypeOf<Result | DelegablePromise<Result>>()
  expectTypeOf(partition).returns.toEqualTypeOf<
    Partition | Promise<Partition>
  >()
  expect(batch(right(1))).toEqual(right([1]))
  expect(await batch(Promise.resolve(right(2)))).toEqual(right([2]))
  expect(partition(right(1))).toEqual({ values: [1], failures: [] })
  function named(asyncJob: boolean) {
    return all(
      asyncJob ? { a: Promise.resolve(right(1)) } : { b: left('missing') },
    )
  }
  expectTypeOf<InferE<Awaited<ReturnType<typeof named>>>>().toEqualTypeOf<
    'missing' | Rejected
  >()
  expect(named(false)).toEqual(left('missing'))
  const jobs: Promise<E>[] = []
  const empty = all(jobs)
  expectTypeOf(empty).toEqualTypeOf<
    Either<Rejected, number[]> | DelegablePromise<Either<Rejected, number[]>>
  >()
  expect(empty).toEqual(right([]))
})

it('specializes an extracted worker for each source and retains its own failures', async () => {
  const damaged = { _tag: 'Damaged', page: 2 } as const
  const jam = { _tag: 'Jam' } as const
  const blank = { _tag: 'Blank' } as const
  async function* inspect<E = never>(row: Either<E, number>) {
    const n = yield* row
    if (!n) return yield* left(blank)
    return yield* acquire(() => n, {
      release: () => (n === 3 ? left(jam) : right(undefined)),
    })
  }
  const rows = [right(1), left(damaged), right(0), right(3)]
  async function* feed() {
    yield* rows
  }
  const result = await scoped(async function* (s) {
    const options = { concurrency: 1 }
    const inline = s.forkEach(rows, options, async function* (row) {
      const n = yield* row
      if (!n) return yield* left(blank)
      return yield* acquire(() => n, {
        release: () => (n === 3 ? left(jam) : right(undefined)),
      })
    })
    const extracted = s.forkEach(feed(), options, inspect)
    // The inline guard eliminates zero. The extracted helper explicitly
    // accepts a number, so its successful result is correspondingly wider.
    expectTypeOf(inline).toEqualTypeOf<
      ForkEachIterator<
        (typeof rows)[number],
        typeof damaged | typeof blank,
        1 | 3,
        typeof jam
      >
    >()
    const answers: number[] = []
    for await (const { result } of extracted) {
      expect((await inline.next()).value?.result).toEqual(result)
      expectTypeOf(result).toEqualTypeOf<
        Exit<
          typeof damaged | typeof blank,
          number,
          unknown,
          unknown,
          typeof jam
        >
      >()
      if (
        result._tag === 'Left' &&
        result.error._tag === 'CleanupFailed' &&
        result.error.failures.every(({ cause }) => cause._tag === 'Jam')
      ) {
        answers.push(-1)
        continue
      }
      answers.push(
        yield* recover(result, {
          Damaged: (error) => right(error.page),
          Blank: () => right(0),
        }),
      )
    }
    expect((await inline.next()).done).toBe(true)
    for await (const { result } of s.forkEach([right(4)], options, inspect)) {
      expectTypeOf(result).toEqualTypeOf<
        Exit<typeof blank, number, unknown, unknown, typeof jam>
      >()
      answers.push(yield* result)
    }
    return answers
  })
  expect(result).toEqual(right([1, 2, 0, -1, 4]))
})
