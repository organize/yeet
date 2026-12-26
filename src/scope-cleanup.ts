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

// Cancellation may arrive while a generator is unwinding a previous Left.
// Only the published primary tells us which one won.
export function isShutdown(error: unknown, reason: unknown): boolean {
  try {
    const primary = isSuppressedError(error) ? error.error : error
    return (
      typeof primary === 'object' &&
      primary !== null &&
      '_tag' in primary &&
      primary._tag === 'Aborted' &&
      'reason' in primary &&
      Object.is(primary.reason, reason)
    )
  } catch {
    return false
  }
}

// A child can outlive the caller's last yield. Its domain union is then
// absent from the parent's type. Keep the payload as a Rejected cause
// across that boundary, and keep the original Left for explicit joins.
type ChildCleanup = {
  failures: readonly unknown[]
  transferred?: readonly Rejected[]
}
let cleanup: WeakMap<Left<unknown>, ChildCleanup> | undefined

export function transfer(error: unknown): Rejected {
  try {
    return isRejectedError(error) ? error : rejected(error)
  } catch (cause) {
    return rejected(cause)
  }
}

export function recordReleaseOutcome(
  result: Left<unknown>,
  failures: readonly unknown[],
): void {
  ;(cleanup ??= new WeakMap()).set(result, { failures })
}

export function hasRecordedCleanup(outcome: Left<unknown>): boolean {
  return !!cleanup?.get(outcome)?.failures.length
}

export function cleanupFailuresFromSettledChildren(
  settled: readonly PromiseSettledResult<Either<any, any>>[],
  primary?: Left<unknown>,
): Rejected[] {
  const failures: Rejected[] = []

  for (const result of settled) {
    // The dependent exit already includes its own cleanup.
    if (primary && result.status === 'fulfilled' && result.value === primary)
      primary = undefined
    else appendSettledCleanup(failures, result)
  }
  return failures
}

export function appendSettledCleanup(
  failures: Rejected[],
  result: PromiseSettledResult<Either<any, any>>,
): void {
  if (result.status === 'rejected') failures.push(rejected(result.reason))
  else appendChildCleanup(failures, result.value)
}

export function appendChildCleanup(
  failures: Rejected[],
  outcome: Either<any, any>,
): void {
  const errors = childCleanup(outcome)
  if (errors.length) failures.push(...errors)
}

export function childCleanup(outcome: Either<any, any>): readonly Rejected[] {
  try {
    return outcome._tag === 'Left'
      ? cleanupFailuresFromOutcome(outcome)
      : NO_CLEANUP_FAILURES
  } catch (cause) {
    return [rejected(cause)]
  }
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

export function cleanupFailuresFromOutcome(
  outcome: Left<unknown>,
  mode?: 'cleanup' | AbortSignal,
): readonly Rejected[] {
  try {
    let entry = cleanup?.get(outcome)
    if (!entry) {
      const error = outcome.error
      // A late rejection is a defect unless the operation merely echoed
      // cancellation. Recorded releases above are never cancellation echoes.
      if (mode !== 'cleanup' && isRejectedError(error))
        return mode?.aborted && isCancellation(error.cause, mode.reason)
          ? NO_CLEANUP_FAILURES
          : [error]
      if (!isSuppressedError(error)) return NO_CLEANUP_FAILURES
      entry = { failures: error.suppressed }
      ;(cleanup ??= new WeakMap()).set(outcome, entry)
    }
    // A cancelled generator step and the child observer may both see
    // this outcome. Keep identity stable for deduplication.
    return (entry.transferred ??= Array.from(entry.failures, transfer))
  } catch (cause) {
    return [rejected(cause)]
  }
}

export function leftFromCleanupFailures(
  cleanupFailures: readonly unknown[],
  primary?: Left<any>,
): Left<any> | undefined {
  if (cleanupFailures.length === 0) return primary
  if (primary !== undefined) return withSuppressed(primary, cleanupFailures)

  const first = cleanupFailures[0]
  return cleanupFailures.length === 1
    ? left(first)
    : left(suppressed(first, cleanupFailures.slice(1)))
}

export function withSuppressed(
  primary: Left<any>,
  cleanupFailures: readonly unknown[],
): Left<any> {
  if (cleanupFailures.length === 0) return primary

  try {
    const error = primary.error
    const combined = left(
      isSuppressedError(error)
        ? suppressed(error.error, [...error.suppressed, ...cleanupFailures])
        : suppressed(error, cleanupFailures),
    )
    // A standalone failed release can itself become the primary when
    // another scope closes. Preserve both layers for a later interrupted join.
    const previous = cleanup?.get(primary)
    if (previous)
      recordReleaseOutcome(combined, [...previous.failures, ...cleanupFailures])
    return combined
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

function isSuppressedError(error: unknown): error is {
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
