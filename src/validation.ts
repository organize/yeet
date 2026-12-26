import type { PlainReturn } from './iteration.ts'

import { type Rejected, rejected } from './async.ts'
import {
  type Either,
  type Outcome,
  type InferA,
  type InferE,
  left,
  right,
} from './either.ts'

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
 * @param e - Outcome to include in this validation pass.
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
function check<T extends Outcome<unknown, unknown>>(
  e: T,
): Generator<
  Checked<T>,
  InferA<T> | ([InferE<T>] extends [never] ? never : undefined),
  undefined
>
function* check<E, A>(
  e: Outcome<E, A>,
): Generator<Outcome<E, A>, A | undefined, undefined> {
  yield e
  return e._tag === 'Right' ? e.value : undefined
}

/** The type of the {@link check} function, for use in generator signatures. */
export type Check = typeof check

/**
 * Accumulate independent failures into `ChecksFailed` in encounter order.
 * Delegate each outcome through `check`. Failed checks resume with `undefined`.
 * The return value is used only when every check succeeds.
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
export function validate<Eff extends Checked<Outcome<any, any>>, Ret>(
  fn: (check: Check) => Generator<Eff, Ret> & PlainReturn<Ret>,
): Either<ChecksFailed<InferE<Eff> | Rejected>, Ret> {
  let errors: (InferE<Eff> | Rejected)[] | undefined
  try {
    const gen = fn(check)
    let next = gen.next()

    while (!next.done) {
      const eff = next.value
      if (eff._tag === 'Left') (errors ??= []).push(eff.error)
      next = gen.next()
    }

    return errors === undefined
      ? right(next.value)
      : left({ _tag: 'ChecksFailed', errors })
  } catch (cause) {
    ;(errors ??= []).push(rejected(cause))
    return left({ _tag: 'ChecksFailed', errors })
  }
}
