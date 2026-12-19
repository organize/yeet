// The success of a delegated step lives in the iterator return slot.
// A sequence consumer discards that slot. Keep these protocols distinct
// in declarations only, including across package entry points.
declare const delegation: unique symbol
export type Delegation = { readonly [delegation]?: true }
type Sequence<T> = T & { readonly [delegation]?: never }
export type AsyncSequence<T> = Sequence<AsyncIterable<T>>
export type ItemSource<T> =
  | AsyncSequence<T>
  | { [Symbol.iterator](): Sequence<Iterator<T>> }
