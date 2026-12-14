import type { Either, InferA, InferE } from './either.ts'

import { toRejectedLeft, type Rejected } from './async.ts'

type Reserved = 'Rejected' | 'Aborted' | 'Suppressed'
export type DomainTag<E> = E extends { readonly _tag: infer K extends string }
  ? string extends K
    ? never
    : Exclude<K, Reserved>
  : never

export function domainTag(error: unknown): string | undefined {
  if (
    (typeof error !== 'object' && typeof error !== 'function') ||
    error === null ||
    !('_tag' in error)
  )
    return
  const tag = error._tag
  if (
    typeof tag === 'string' &&
    tag !== 'Rejected' &&
    tag !== 'Aborted' &&
    tag !== 'Suppressed'
  )
    return tag
  return undefined
}

type Handlers<E> = {
  [K in DomainTag<E>]?: (
    error: E & { readonly _tag: K },
  ) => Either<unknown, unknown>
}
type Handled<H> = {
  [K in keyof H]-?: H[K] extends (...args: never[]) => unknown ? K : never
}[keyof H]
// A caller can choose between different handler maps at runtime. Only
// shared keys are guaranteed, but every branch can contribute outcomes.
type Result<H> = H extends unknown
  ? ReturnType<Extract<H[keyof H], (...args: never[]) => unknown>>
  : never

/** Apply one handler to a settled domain failure. Preserve every other outcome. */
export function recover<
  T extends Either<unknown, unknown>,
  H extends Handlers<InferE<T>>,
>(
  outcome: T,
  handlers: H & NoInfer<Record<Exclude<keyof H, DomainTag<InferE<T>>>, never>>,
): Either<
  | Exclude<InferE<T>, { readonly _tag: Handled<H> }>
  | InferE<Result<H>>
  | Rejected,
  InferA<T> | InferA<Result<H>>
>
export function recover(
  outcome: Either<unknown, unknown>,
  handlers: Record<
    string,
    ((error: unknown) => Either<unknown, unknown>) | undefined
  >,
): Either<unknown, unknown> {
  try {
    if (outcome._tag === 'Right') return outcome
    const tag = domainTag(outcome.error)
    if (tag === undefined || !Object.hasOwn(handlers, tag)) return outcome
    return handlers[tag]?.(outcome.error) ?? outcome
  } catch (cause) {
    return toRejectedLeft(cause)
  }
}
