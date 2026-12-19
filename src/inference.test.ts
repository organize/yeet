/* oxlint-disable typescript/promise-function-async -- Check the exact return types without async wrappers. */
import { expect, expectTypeOf, it } from 'vitest'

import {
  all,
  collectAll,
  left,
  right,
  scoped,
  type Either,
  type InferE,
  type Rejected,
  type Exit,
  type ExitError,
  type AllFailed,
  type ScopeSignal,
  type OutcomePromise,
  type Selected,
  type Collected,
} from './index.ts'

it('accepts dynamic group selection without losing the tuple or race results', async () => {
  async function* use(s: ScopeSignal) {
    const tasks = [() => right(1), () => right('x')] as const
    function group(mode: 'forkAll' | 'forkFirst' | 'forkRace') {
      return s[mode](tasks)
    }
    const joined = yield* group('forkAll')
    expectTypeOf(joined).toEqualTypeOf<[number, string] | number | string>()
    const first = s.forkFirst([
      (child) => {
        expectTypeOf(child).toEqualTypeOf<ScopeSignal>()
        return left('empty')
      },
      () => right(1),
    ])
    expectTypeOf(first).toEqualTypeOf<
      OutcomePromise<
        Exit<AllFailed<[ExitError<'empty'>, ExitError<never>]>, number>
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
  type Partition = Collected<Rejected, number>
  function batch(value: E | Promise<E>) {
    return all([value])
  }
  function partition(value: E | Promise<E>) {
    return collectAll([() => value])
  }
  expectTypeOf(batch).returns.toEqualTypeOf<Result | OutcomePromise<Result>>()
  expectTypeOf(partition).returns.toEqualTypeOf<
    Partition | Promise<Partition>
  >()
  expect(batch(right(1))).toEqual(right([1]))
  expect(await batch(Promise.resolve(right(2)))).toEqual(right([2]))
  expect(partition(right(1))).toEqual({ values: [1], errors: [] })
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
    Either<Rejected, number[]> | OutcomePromise<Either<Rejected, number[]>>
  >()
  expect(empty).toEqual(right([]))
})
