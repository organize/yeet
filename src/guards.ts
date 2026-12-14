import { failureFrom, toRejectedLeft, type Rejected } from './async.ts'
import { type Either, type Right, right } from './either.ts'

const RIGHT_VOID = /* @__PURE__ */ right(undefined) as Right<void>

/** Check a condition. Only a false condition calls the error factory. */
export function ensure<const E>(
  cond: boolean,
  onFail: () => E,
): Either<E | Rejected, void>
/**
 * Return the original value narrowed by a type guard. The error factory
 * receives the input on failure. Throws from either callback become Rejected.
 *
 * @example
 * ```ts
 * const id = yield* ensure(input, (x) => typeof x === 'string', () => 'BadId')
 * ```
 */
export function ensure<A, B extends A, const E>(
  value: A,
  guard: (value: A) => value is B,
  onFail: (value: A) => E,
): Either<E | Rejected, B>
/** Check a value with a synchronous predicate, preserving it on success. */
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

/** Return a non-nullish value or call the error factory for null and undefined. */
export function ensureNotNull<A, const E>(
  value: A | null | undefined,
  onNull: () => E,
): Either<E | Rejected, NonNullable<A>> {
  return value != null ? right(value) : failureFrom(onNull)
}
