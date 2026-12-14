import { type Rejected, rejected, suppressed } from './async.ts'
import { type Either, type Left, left } from './either.ts'

export const NO_CLEANUP_FAILURES: readonly Rejected[] = []

export function cleanupFailuresFromSettledChildren(
  settled: readonly PromiseSettledResult<Either<any, any>>[],
): Rejected[] {
  const failures: Rejected[] = []

  for (const result of settled) {
    if (result.status === 'rejected') {
      failures.push(rejected(result.reason))
      continue
    }

    if (result.value._tag === 'Left') {
      appendCleanupFailures(result.value.error, failures)
    }
  }

  return failures
}

export function cleanupFailuresFromDispose(cause: unknown): Rejected[] {
  const failures: Rejected[] = []
  while (cause instanceof SuppressedError) {
    failures.push(rejected(cause.error))
    cause = cause.suppressed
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
  if (isRejectedError(error)) {
    failures.push(error)
    return
  }
  if (!isSuppressedError(error)) return

  for (const suppressedError of error.suppressed) {
    appendCleanupFailures(suppressedError, failures)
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

  const error = primary.error
  return left(
    isSuppressedError(error)
      ? suppressed(error.error, [...error.suppressed, ...cleanupFailures])
      : suppressed(error, cleanupFailures),
  )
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
