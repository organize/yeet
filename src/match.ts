import type { Either, InferA, InferE } from './either.ts'

type Tagged = { readonly _tag: string }
type Cases<E extends Tagged, A> = {
  Right: (value: A) => unknown
} & {
  [K in E['_tag']]: (error: E & { readonly _tag: K }) => unknown
}

/** Eliminate a settled outcome with a closed set of tagged errors.
 * Like a switch, this returns the selected expression unchanged. */
export function match<
  T extends Either<Tagged, unknown>,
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
  outcome: Either<Tagged, unknown>,
  handlers: Record<string, (value: unknown) => unknown>,
): unknown {
  if (outcome._tag === 'Right') return handlers['Right']!(outcome.value)
  const error = outcome.error
  return handlers[error._tag]!(error)
}
