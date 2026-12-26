import type { Outcome, Left, Right } from './either.ts'

// The success of a delegated step lives in the iterator return slot.
// A sequence consumer discards that slot. Keep these protocols distinct
// in declarations only, including across package entry points.
declare const delegation: unique symbol
export type Delegation = { readonly [delegation]?: true }
type Sequence<T> = T & { readonly [delegation]?: never }
export type AsyncSequence<T> = Sequence<{
  [Symbol.asyncIterator](): Sequence<AsyncIterator<T>>
}>
export type SyncSequence<T, R = unknown> = {
  [Symbol.iterator](): Sequence<Iterator<T, R>>
}
export type ItemSource<T> = AsyncSequence<T> | SyncSequence<T>

// A nested yield* hands the iterator return directly to its caller.
// Outcomes belong on the yield channel, never in the return slot.
type ReturnError = {
  readonly 'Delegate outcomes with yield* instead of returning them': never
}
type AnyOutcome = Outcome<unknown, unknown>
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
