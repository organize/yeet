import type { PlainReturn } from './iteration.ts'

import {
  type CleanupCause,
  type Suppressed,
  type Rejected,
  rejected,
} from './async.ts'
import { type Either, type InferA, type InferE, left, right } from './either.ts'
import {
  type RetainedCleanup,
  withSuppressed,
  retainCleanup,
} from './scope-cleanup.ts'

// Only check can yield a resumable step. A delegated Left from an ordinary
// Either assumes it will never resume. Branding costs no runtime allocation.
declare const checked: unique symbol
type Checked<T> = T & { readonly [checked]: true }

export type ChecksFailed<E> = {
  readonly _tag: 'ChecksFailed'
  readonly errors: E[]
}

/**
 * Record one outcome inside `validate`. A Left adds its error and resumes
 * with `undefined`. A known Right keeps its payload type.
 *
 * @param e - Either to include in this validation pass.
 *
 * @example
 * ```ts
 * validate(function* (check) {
 *   const count = yield* check(right(3))
 *   yield* check(ensure(count > 0, () => "Empty"))
 *   return count
 * })
 * ```
 */
function check<T extends Either<unknown, unknown>>(
  e: T,
): Generator<
  Checked<T>,
  InferA<T> | ([InferE<T>] extends [never] ? never : undefined),
  undefined
>
function* check<E, A>(
  e: Either<E, A>,
): Generator<Either<E, A>, A | undefined, undefined> {
  yield e
  return e._tag === 'Right' ? e.value : undefined
}

/** The type of the {@link check} function, for use in generator signatures. */
export type Check = typeof check

type ValidationResult<
  T,
  A,
  E = ChecksFailed<InferE<T> | Rejected>,
  C = CleanupCause<InferE<T>>,
> = Either<E | ([C] extends [never] ? never : Suppressed<E, C>), A>

/**
 * Accumulate independent failures into `ChecksFailed` in encounter order.
 * Delegate each outcome through `check`. Failed checks resume with `undefined`.
 * The return value is used only when every check succeeds. The aggregate
 * forwards any failed releases observed by the checks.
 *
 * @param fn - Synchronous generator receiving the resumable `check` helper.
 *
 * @example
 * ```ts
 * const result = validate(function* (check) {
 *   yield* check(ensure(false, () => "MissingName"))
 *   yield* check(ensure(false, () => "MissingEmail"))
 * }) // Both errors are retained.
 * ```
 */
export function validate<Eff extends Either<any, any>, Ret>(
  fn: (check: Check) => Generator<Checked<Eff>, Ret> & PlainReturn<Ret>,
): ValidationResult<Eff, Ret>
export function validate(
  fn: (check: Check) => Generator<Checked<Either<unknown, unknown>>, unknown>,
): Either<unknown, unknown> {
  let cleanup: RetainedCleanup | undefined
  let errors: unknown[] | undefined
  try {
    const gen = fn(check)
    let next = gen.next()

    while (!next.done) {
      const eff = next.value
      if (eff._tag === 'Left') {
        ;(errors ??= []).push(eff.error)
        cleanup = retainCleanup(cleanup, eff)
      }
      next = gen.next()
    }

    if (!errors) return right(next.value)
  } catch (cause) {
    ;(errors ??= []).push(rejected(cause))
  }
  const failure = left({ _tag: 'ChecksFailed', errors })
  return cleanup ? withSuppressed(failure, cleanup) : failure
}
