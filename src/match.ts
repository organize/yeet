import type { Either, InferA, InferE, Primitive } from './either.ts'

type Tagged = { readonly _tag: string }
type Cases<E extends Tagged, A> = {
  Right: (value: A) => unknown
} & {
  [K in E['_tag']]: (error: E & { readonly _tag: K }) => unknown
}

type Complete<E extends Tagged, H> = 'Right' extends E['_tag']
  ? never
  : Record<Exclude<keyof H, 'Right' | E['_tag']>, never>

/**
 * Infer the union of literal answers when every branch returns a primitive.
 *
 * @param outcome - Either with tagged errors.
 * @param handlers - One function per error tag plus `Right` for success.
 *
 * @example
 * ```ts
 * const status = match(left({ _tag: "Missing" }), {
 *   Missing: () => "gone",
 *   Right: () => "ready",
 * })
 * // status: "gone" | "ready"
 * ```
 */
export function match<
  T extends Either<Tagged, unknown>,
  R extends Record<'Right' | InferE<T>['_tag'], Primitive>,
>(
  outcome: T,
  handlers: {
    [K in keyof R]: (
      value: K extends 'Right' ? InferA<T> : InferE<T> & { readonly _tag: K },
    ) => R[K]
  } & NoInfer<Complete<InferE<T>, R>>,
): R[keyof R]
/**
 * Handle every error tag and the success branch. The selected handler’s
 * return value passes through unchanged.
 *
 * @param outcome - Either with tagged errors.
 * @param handlers - One function per error tag plus `Right` for the success value.
 *
 * @example
 * ```ts
 * function label(result: Either<{ _tag: "Missing" }, number>) {
 *   return match(result, { Missing: () => "none", Right: n => String(n) })
 * }
 * ```
 */
export function match<
  T extends Either<Tagged, unknown>,
  H extends Cases<InferE<T>, InferA<T>>,
>(
  outcome: T,
  handlers: H & NoInfer<Complete<InferE<T>, H>>,
): ReturnType<Extract<H[keyof H], (...args: never[]) => unknown>>
export function match(
  outcome: Either<Tagged, unknown>,
  handlers: Record<string, (value: unknown) => unknown>,
): unknown {
  if (outcome._tag === 'Right') return handlers['Right']!(outcome.value)
  const error = outcome.error
  return handlers[error._tag]!(error)
}
