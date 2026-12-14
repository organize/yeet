import { type Rejected, rejected } from './async.ts'
import { type Either, type InferA, type InferE, left, right } from './either.ts'

/**
 * Yields an `Either` and unwraps the success value, for use inside a
 * {@link validate} generator. Unlike `yield*` inside {@link either}, a `Left`
 * does **not** short-circuit: all checks run and errors are accumulated.
 *
 * A known Right keeps its payload type. A step that can fail also
 * returns `undefined` when the result is a Left.
 *
 * @param e - An `Either` value to check.
 */
function check<T extends Either<unknown, unknown>>(
  e: T,
): Generator<
  T,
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

/**
 * Runs a generator as a validation computation, accumulating **all** errors
 * rather than stopping at the first `Left`.
 *
 * Each `Either` should be yielded via the injected {@link check} helper, which
 * allows the generator to continue past failures. If any errors were collected,
 * returns `Left<E[]>`; otherwise returns `Right<Ret>`.
 *
 * @param fn - A function that receives `check` and returns a generator.
 *
 * @example
 * ```ts
 * const result = validate(function* (check) {
 *   const age  = yield* check(validateAge(input.age))
 *   const name = yield* check(validateName(input.name))
 *   return { age, name }
 * })
 * ```
 */
export function validate<Eff extends Either<any, any>, Ret>(
  fn: (check: Check) => Generator<Eff, Ret>,
): Either<(InferE<Eff> | Rejected)[], Ret> {
  let errors: (InferE<Eff> | Rejected)[] | undefined
  try {
    const gen = fn(check)
    let next = gen.next()

    while (!next.done) {
      const eff = next.value
      if (eff._tag === 'Left') (errors ??= []).push(eff.error)
      next = gen.next()
    }

    return errors === undefined ? right(next.value) : left(errors)
  } catch (cause) {
    ;(errors ??= []).push(rejected(cause))
    return left(errors)
  }
}
