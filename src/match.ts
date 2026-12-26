import type { Outcome, InferA, InferE } from './either.ts'

type Tagged = { readonly _tag: string }
type Cases<E extends Tagged, A> = {
  Right: (value: A) => unknown
} & {
  [K in E['_tag']]: (error: E & { readonly _tag: K }) => unknown
}

/**
 * Handle every error tag and the success branch. The selected handler’s
 * return value passes through unchanged.
 *
 * @param outcome - Outcome with tagged errors.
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
  T extends Outcome<Tagged, unknown>,
  H extends Cases<InferE<T>, InferA<T>>,
>(
  outcome: T,
  handlers: H &
    NoInfer<
      'Right' extends InferE<T>['_tag']
        ? never
        : Record<Exclude<keyof H, 'Right' | InferE<T>['_tag']>, never>
    >,
): ReturnType<Extract<H[keyof H], (...args: never[]) => unknown>>
export function match(
  outcome: Outcome<Tagged, unknown>,
  handlers: Record<string, (value: unknown) => unknown>,
): unknown {
  if (outcome._tag === 'Right') return handlers['Right']!(outcome.value)
  const error = outcome.error
  return handlers[error._tag]!(error)
}
