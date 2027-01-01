import type { Either, Left, Right } from './either.ts'

// The success of a delegated step lives in the iterator return slot.
// A sequence consumer discards that slot. Keep these protocols distinct
// in declarations only, including across package entry points.
declare const delegation: unique symbol
export type Delegation = { readonly [delegation]?: true }
type Sequence<T> = T & { readonly [delegation]?: never }

// Pulling with next() resumes a suspended yield with undefined. A function
// property checks the input strictly even when two required replies
// intersect to never (iterator methods are bivariant).
type Pull<I> = Sequence<I> & { next: (value: undefined) => unknown }

// Infer the actual result from next().then even when the reader accepts
// unknown. Only yielded requests need an owner. Ignore the return value.
type Published<R> = R extends IteratorYieldResult<infer T> ? T : never
type DataOnly<T> = unknown extends T
  ? unknown
  : [Extract<T, Owned<unknown>>] extends [never]
    ? unknown
    : { readonly 'Delegate owned requests inside scoped': never }
type OnPull = <R>(result: R & NoInfer<DataOnly<Published<R>>>) => void
type CheckedPull = { next(): { then: (each: OnPull) => unknown } }

export type AsyncSequence<T> = Sequence<{
  [Symbol.asyncIterator](): Pull<AsyncIterator<T, unknown>> & CheckedPull
}>
export type SyncSequence<T, R = unknown> = {
  [Symbol.iterator](): Pull<Iterator<T, R>>
}
export type ItemSource<T> = AsyncSequence<T> | SyncSequence<T>

// A nested yield* hands the iterator return directly to its caller.
// Outcomes belong on the yield channel, never in the return slot.
type ReturnError = {
  readonly 'Delegate outcomes with yield* instead of returning them': never
}
type AnyOutcome = Either<unknown, unknown>
export type PlainReturn<T> = [Extract<T, AnyOutcome>] extends [never]
  ? unknown
  : ReturnError

// Distribute before joining task results so an unknown success in another
// task cannot hide a generator returning a live outcome.
type Returned<T> =
  T extends AsyncGenerator<unknown, infer A, unknown>
    ? Extract<A, AnyOutcome>
    : never
export type TaskReturn<T> = [Returned<Awaited<T>>] extends [never]
  ? unknown
  : ReturnError

// Keep the failure channel in the type without pretending a suspended
// operation is a settled Left that a sequential runner could handle.
declare const failure: unique symbol
export type Owned<E> = { readonly _tag: 'Owned'; readonly [failure]: E }
export type ScopedStep<E = any, A = any> = Left<E> | Right<A> | Owned<E>
