import { failureFrom, toRejectedLeft, type Rejected } from './async.ts'
import { type Either, type Right, right } from './either.ts'

const RIGHT_VOID = /* @__PURE__ */ right(undefined) as Right<void>

/**
 * Succeed with `void` when the condition holds. A throwing error factory
 * produces `Rejected`.
 *
 * @param cond - Condition to require.
 * @param onFail - Creates the failure only when the condition is false.
 *
 * @example
 * ```ts
 * const seats = 3
 * const available = ensure(seats > 0, () => ({ _tag: "SoldOut" }))
 * ```
 */
export function ensure<const E>(
  cond: boolean,
  onFail: () => E,
): Either<E | Rejected, void>
/**
 * Return the original value narrowed by a type guard. The error factory
 * receives the input on failure. Throws from either callback become Rejected.
 *
 * @param value - Input to narrow.
 * @param guard - Type guard for the success branch.
 * @param onFail - Creates the error from the original input.
 *
 * @example
 * ```ts
 * function readId(input: unknown) {
 *   return ensure(input, x => typeof x === "string", () => "BadId")
 * }
 * ```
 */
export function ensure<A, B extends A, const E>(
  value: A,
  guard: (value: A) => value is B,
  onFail: (value: A) => E,
): Either<E | Rejected, B>
/**
 * Check a value with a synchronous predicate, preserving it on success.
 *
 * @param value - Input to preserve.
 * @param predicate - Synchronous test.
 * @param onFail - Creates the error from the failing value.
 *
 * @example
 * ```ts
 * const size = ensure(42, n => n > 0, n => ({ _tag: "InvalidSize", n }))
 * ```
 */
export function ensure<A, const E>(
  value: A,
  predicate: (value: A) => boolean,
  onFail: (value: A) => E,
): Either<E | Rejected, A>
export function ensure<A, E>(
  value: A,
  check: (() => E) | ((value: A) => boolean),
  onFail?: (value: A) => E,
): Either<E | Rejected, A | void> {
  if (onFail === undefined)
    return value ? RIGHT_VOID : failureFrom(check as () => E)
  try {
    return check(value) ? right(value) : failureFrom(onFail, value)
  } catch (cause) {
    return toRejectedLeft(cause)
  }
}
