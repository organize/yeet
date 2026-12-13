import { failureFrom, type Rejected } from './async.ts'
import { type Either, type Right, right } from './either.ts'

const RIGHT_VOID = /* @__PURE__ */ right(undefined) as Right<void>

/**
 * Returns `Right<void>` when `cond` is `true`, otherwise calls `onFail` and
 * returns its result as `Left<E>`.
 *
 * @param cond - The condition to assert.
 * @param onFail - Produces the error value when the condition is false.
 */
export function ensure<const E>(
  cond: boolean,
  onFail: () => E,
): Either<E | Rejected, void> {
  return cond ? RIGHT_VOID : failureFrom(onFail)
}

/**
 * Returns `Right<A>` when `value` is non-nullish, otherwise calls `onNull`
 * and returns its result as `Left<E>`.
 *
 * @param value - The potentially nullish value.
 * @param onNull - Produces the error value when `value` is `null` or `undefined`.
 */
export function ensureNotNull<A, const E>(
  value: A | null | undefined,
  onNull: () => E,
): Either<E | Rejected, A> {
  return value != null ? right(value) : failureFrom(onNull)
}
