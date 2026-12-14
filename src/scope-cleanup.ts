import { type Rejected, rejected, suppressed } from './async.ts'
import { type Either, type Left, left } from './either.ts'

export const NO_CLEANUP_FAILURES: readonly Rejected[] = []

// Node timers wrap the supplied reason in an AbortError. Arbitrary
// rejection values may be revoked proxies or have throwing getters.
export function isCancellation(cause: unknown, reason: unknown): boolean {
  if (Object.is(cause, reason)) return true
  try {
    return (
      cause instanceof Error &&
      cause.name === 'AbortError' &&
      Object.is(cause.cause, reason)
    )
  } catch {
    return false
  }
}

export function cleanupFailuresFromSettledChildren(
  settled: readonly PromiseSettledResult<Either<any, any>>[],
): Rejected[] {
  const failures: Rejected[] = []

  for (const result of settled) {
    if (result.status === 'rejected') {
      failures.push(rejected(result.reason))
      continue
    }

    try {
      if (result.value._tag === 'Left') {
        appendCleanupFailures(result.value.error, failures)
      }
    } catch (cause) {
      failures.push(rejected(cause))
    }
  }

  return failures
}

export function cleanupFailuresFromDispose(cause: unknown): Rejected[] {
  const failures: Rejected[] = []
  // A disposer can throw any value, including a revoked proxy or a
  // cyclic SuppressedError. Preserve an opaque cause instead of probing it.
  try {
    const seen = new Set<unknown>()
    while (cause instanceof SuppressedError && !seen.has(cause)) {
      seen.add(cause)
      failures.push(rejected(cause.error))
      cause = cause.suppressed
    }
  } catch {
    // The original thrown value is still available below.
  }
  failures.push(rejected(cause))
  return failures
}

export function cleanupFailuresFromError(error: unknown): readonly Rejected[] {
  const failures: Rejected[] = []
  appendCleanupFailures(error, failures)
  return failures.length === 0 ? NO_CLEANUP_FAILURES : failures
}

function appendCleanupFailures(error: unknown, failures: Rejected[]): void {
  try {
    if (isRejectedError(error)) {
      failures.push(error)
      return
    }
    if (!isSuppressedError(error)) return
    // Suppressed.suppressed contains only Rejected entries. Never follow
    // arbitrary nested graphs supplied by a domain error.
    for (const defect of error.suppressed) {
      if (isRejectedError(defect)) failures.push(defect)
    }
  } catch (cause) {
    failures.push(rejected(cause))
  }
}

export function leftFromCleanupFailures(
  cleanupFailures: readonly Rejected[],
  primary?: Left<any>,
): Left<any> | undefined {
  if (cleanupFailures.length === 0) return primary
  if (primary !== undefined) return withSuppressed(primary, cleanupFailures)

  const first = cleanupFailures[0] as Rejected
  return cleanupFailures.length === 1
    ? left(first)
    : left(suppressed(first, cleanupFailures.slice(1)))
}

export function withSuppressed(
  primary: Left<any>,
  cleanupFailures: readonly Rejected[],
): Left<any> {
  if (cleanupFailures.length === 0) return primary

  try {
    const error = primary.error
    return left(
      isSuppressedError(error)
        ? suppressed(error.error, [...error.suppressed, ...cleanupFailures])
        : suppressed(error, cleanupFailures),
    )
  } catch (cause) {
    return left(suppressed(rejected(cause), cleanupFailures))
  }
}

function isRejectedError(error: unknown): error is Rejected {
  return (
    error !== null &&
    typeof error === 'object' &&
    (error as { readonly _tag?: unknown })._tag === 'Rejected'
  )
}

export function isSuppressedError(error: unknown): error is {
  readonly _tag: 'Suppressed'
  readonly error: unknown
  readonly suppressed: readonly unknown[]
} {
  return (
    error !== null &&
    typeof error === 'object' &&
    (error as { readonly _tag?: unknown })._tag === 'Suppressed' &&
    Array.isArray((error as { readonly suppressed?: unknown }).suppressed)
  )
}
