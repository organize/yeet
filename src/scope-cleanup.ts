import {
  type CleanupFailed,
  type Incident,
  type Suppressed,
  type Rejected,
  incident,
  rejected,
} from './async.ts'
import { type Either, type Left, left } from './either.ts'

export const NO_CLEANUP_FAILURES: readonly Incident<Rejected>[] = []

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
export function transfer(error: unknown): Rejected {
  try {
    return isRejectedError(error) ? error : rejected(error)
  } catch (cause) {
    return rejected(cause)
  }
}

export function cleanupFailuresFromSettledChildren(
  settled: readonly PromiseSettledResult<Either<any, any>>[],
  primary?: Left<unknown>,
): Incident<Rejected>[] {
  const failures: Incident<Rejected>[] = []

  for (const result of settled) {
    // The dependent exit already includes its own cleanup.
    if (primary && result.status === 'fulfilled' && result.value === primary)
      primary = undefined
    else appendSettledCleanup(failures, result)
  }
  return failures
}

export function appendSettledCleanup(
  failures: Incident<Rejected>[],
  result: PromiseSettledResult<Either<any, any>>,
): void {
  if (result.status === 'rejected')
    failures.push(incident(rejected(result.reason)))
  else appendChildCleanup(failures, result.value)
}

export function appendChildCleanup(
  failures: Incident<Rejected>[],
  outcome: Either<any, any>,
): void {
  const errors = childCleanup(outcome)
  if (errors.length) failures.push(...errors)
}

export function childCleanup(
  outcome: Either<any, any>,
): readonly Incident<Rejected>[] {
  try {
    return outcome._tag === 'Left'
      ? cleanupFailuresFromOutcome(outcome)
      : NO_CLEANUP_FAILURES
  } catch (cause) {
    return [incident(rejected(cause))]
  }
}

export function cleanupFailuresFromDispose(
  cause: unknown,
): Incident<Rejected>[] {
  const failures: Incident<Rejected>[] = []
  // A disposer can throw any value, including a revoked proxy or a
  // cyclic SuppressedError. Preserve an opaque cause instead of probing it.
  try {
    const seen = new Set<unknown>()
    while (cause instanceof SuppressedError && !seen.has(cause)) {
      seen.add(cause)
      failures.push(incident(rejected(cause.error)))
      cause = cause.suppressed
    }
  } catch {
    // The original thrown value is still available below.
  }
  failures.push(incident(rejected(cause)))
  return failures
}

type Entries = readonly Incident<unknown>[]
// Borrow the first list. Only allocate a set when distinct reports meet.
export type RetainedCleanup = Entries | Set<Incident<unknown>>

function materialize(entries: RetainedCleanup): Entries {
  return entries instanceof Set ? [...entries] : entries
}

function entries(error: unknown): Entries {
  if (!error || typeof error !== 'object' || !('_tag' in error))
    return NO_CLEANUP_FAILURES
  let tag: unknown
  try {
    tag = error._tag
  } catch {
    return NO_CLEANUP_FAILURES
  }
  const list =
    tag === 'CleanupFailed'
      ? (error as CleanupFailed).failures
      : tag === 'Suppressed'
        ? (error as Suppressed).suppressed
        : undefined
  return Array.isArray(list) ? list : NO_CLEANUP_FAILURES
}

// A shared report can reach both sides of a join. Preserve the first
// occurrence of each incident, even when two closes returned the same error.
function append(
  prior: RetainedCleanup | undefined,
  next: Entries,
): RetainedCleanup {
  if (!prior || prior === next) return next
  const seen = prior instanceof Set ? prior : new Set(prior)
  for (const entry of next) seen.add(entry)
  return seen
}

export function retainCleanup(
  retained: RetainedCleanup | undefined,
  outcome: Left<unknown>,
): RetainedCleanup | undefined {
  try {
    const next = entries(outcome.error)
    return next.length ? append(retained, next) : retained
  } catch (cause) {
    return append(retained, [incident(rejected(cause))])
  }
}

export function cleanupFailuresFromOutcome(
  outcome: Left<unknown>,
  mode?: 'cleanup' | AbortSignal,
  seen?: Set<Incident<unknown> | Left<unknown>>,
): readonly Incident<Rejected>[] {
  try {
    const error = outcome.error
    if (mode !== 'cleanup' && isRejectedError(error))
      return mode?.aborted && isCancellation(error.cause, mode.reason)
        ? NO_CLEANUP_FAILURES
        : [incident(error)]
    const list = entries(error)
    if (!list.length) return NO_CLEANUP_FAILURES
    if (!seen) return list.map(transferIncident)
    const result: Incident<Rejected>[] = []
    for (const entry of list) {
      if (seen.has(entry)) continue
      seen.add(entry)
      result.push(transferIncident(entry))
    }
    return result
  } catch (cause) {
    return [incident(rejected(cause))]
  }
}

export function transferIncident(entry: Incident<unknown>): Incident<Rejected> {
  const cause = entry.cause
  const value = transfer(cause)
  return cause === value ? (entry as Incident<Rejected>) : incident(value)
}

export function leftFromCleanupFailures(
  retained: RetainedCleanup,
  primary?: Left<any>,
): Left<any> | undefined {
  const failures = materialize(retained)
  if (!failures.length) return primary
  if (primary) return withSuppressed(primary, failures)
  return left({ _tag: 'CleanupFailed', failures })
}

// A retained Set belongs to this join. Consume it once, placing incidents
// from the primary first without building another Set or copying its tail.
function merge(prior: Entries, retained: RetainedCleanup): Entries {
  if (!prior.length) return materialize(retained)
  if (retained instanceof Set) {
    for (const entry of prior) retained.delete(entry)
    if (!retained.size) return prior
    // oxlint-disable-next-line unicorn/no-new-array -- allocate the final length once.
    const list = new Array<Incident<unknown>>(prior.length + retained.size)
    let i = 0
    for (const entry of prior) list[i++] = entry
    for (const entry of retained) list[i++] = entry
    return list
  }
  if (prior === retained) return prior
  if (prior.length === 1 && retained.length === 1)
    return prior[0] === retained[0] ? prior : [prior[0]!, retained[0]!]
  const seen = new Set(prior)
  for (const entry of retained) seen.add(entry)
  return seen.size === prior.length ? prior : [...seen]
}

export function withSuppressed(
  primary: Left<any>,
  retained: RetainedCleanup,
): Left<any> {
  if (!(retained instanceof Set) && !retained.length) return primary
  try {
    const error: unknown = primary.error
    const prior = entries(error)
    const all = merge(prior, retained)
    if (all === prior) return primary
    if (
      prior.length &&
      (error as CleanupFailed | Suppressed)._tag === 'CleanupFailed'
    )
      return left({ _tag: 'CleanupFailed', failures: all })
    return left({
      _tag: 'Suppressed',
      error: prior.length ? (error as Suppressed).error : error,
      suppressed: all,
    })
  } catch (cause) {
    return left({
      _tag: 'Suppressed',
      error: rejected(cause),
      suppressed: materialize(retained),
    })
  }
}

function isRejectedError(error: unknown): error is Rejected {
  return (
    error !== null &&
    typeof error === 'object' &&
    '_tag' in error &&
    error._tag === 'Rejected'
  )
}
function isSuppressedError(error: unknown): error is Suppressed {
  return (
    error !== null &&
    typeof error === 'object' &&
    '_tag' in error &&
    error._tag === 'Suppressed' &&
    Array.isArray((error as Suppressed).suppressed)
  )
}
