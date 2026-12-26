import type { PlainReturn, ScopedStep } from './iteration.ts'

import {
  type DirectError,
  type ScopedExit,
  type Rejected,
  aborted,
  toRejectedLeft,
} from './async.ts'
import { cancelTimer, timer, milliseconds, type Delay } from './clock.ts'
import { type Outcome, type Left, left } from './either.ts'
import {
  delegable,
  withObserver,
  type OutcomePromise,
} from './outcome-promise.ts'
import { domainTag, type DomainTag } from './recover.ts'
import { hasRecordedCleanup } from './scope-cleanup.ts'
import { runScoped, type ScopeBody } from './scope-task.ts'
import { Scope } from './scope.ts'
import { traceOf, type TraceNode } from './trace-context.ts'

/** The scope's own time budget expired. */
export type Timeout = { readonly _tag: 'Timeout'; readonly ms: number }

type DeadlineOptions = { readonly ms: Delay; readonly signal?: AbortSignal }

function checkDelay(ms: number): Left<Rejected> | undefined {
  if (!Number.isInteger(ms) || ms < 0 || ms > 2_147_483_647)
    return toRejectedLeft(
      new RangeError('Expected an integer delay between 0 and 2147483647 ms'),
    )
  return undefined
}

/**
 * Cancel a scope on expiry and wait for it to unwind. A timeout requests
 * cooperative cancellation, so cleanup can take the total time past `ms`.
 *
 * @param options - Time budget in milliseconds or a `Temporal.Duration` and optional parent `signal`.
 * @param body - Async generator receiving the scope’s cancellation signal.
 *
 * @example
 * ```ts
 * const exit = await deadline({ ms: 500 }, async function* (s) {
 *   const response = yield* attempt(() => fetch("https://example.org", { signal: s }))
 *   return response.status
 * })
 * ```
 */
function deadline<Eff extends ScopedStep, Ret>(
  options: DeadlineOptions,
  body: ScopeBody<Eff, Ret> & PlainReturn<Ret>,
): OutcomePromise<ScopedExit<Timeout | DirectError<Eff>, Ret>> {
  return delegable(runDeadline(options, body))
}

function runDeadline<Eff extends ScopedStep, Ret>(
  options: DeadlineOptions,
  body: ScopeBody<Eff, Ret>,
): Promise<ScopedExit<Timeout | DirectError<Eff>, Ret>> {
  try {
    const { ms: budget, signal } = options
    const ms = milliseconds(budget)
    const invalid = checkDelay(ms)
    if (invalid) return Promise.resolve(invalid)
    const trace = traceOf(signal)?.task('deadline', body)
    const cancelled = signal?.aborted
    if (cancelled || ms === 0) {
      const failure = cancelled
        ? left(aborted(signal.reason))
        : left({ _tag: 'Timeout', ms })
      trace?.cancel(failure)
      trace?.end(failure)
      return Promise.resolve(failure)
    }
    return runScoped(body, new Scope(signal, trace), ms)
  } catch (cause) {
    return Promise.resolve(toRejectedLeft(cause))
  }
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  // Announcing backoff can synchronously cancel the parent through onEvent.
  if (signal?.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    function finish() {
      cancelTimer(timeout)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timeout = timer(signal, 'backoff', ms, finish)
    signal?.addEventListener('abort', finish, { once: true })
  })
}

// Contextual typing checks options before it infers an inline generator's
// yields. Allow strings during that pass, then check the inferred tags.
// Aggregates can include cancellation, defects and failed releases.
type AggregateTag = 'AllFailed' | 'ChecksFailed'
type RetryTag<Eff> =
  Outcome<any, any> extends Eff
    ? string
    : Exclude<DomainTag<DirectError<Eff>>, AggregateTag>

type RetryOptions<Eff> = {
  readonly attempts: number
  readonly on: readonly RetryTag<Eff>[]
  readonly backoffMs?: Delay
  readonly signal?: AbortSignal
}

/**
 * Retry selected primary domain failures. Each attempt gets a fresh scope
 * and closes before the next one starts.
 *
 * @param options - Total `attempts`, retryable tags in `on`, parent `signal` and optional `backoffMs` in milliseconds or a `Temporal.Duration`.
 * @param body - Async generator factory invoked once per attempt.
 *
 * @example
 * ```ts
 * let busy = true
 * const exit = await retry({ attempts: 2, on: ["Busy"] }, async function* () {
 *   if (busy) {
 *     busy = false
 *     yield* left({ _tag: "Busy" })
 *   }
 *   return "ready"
 * })
 * ```
 */
function retry<Eff extends ScopedStep, Ret>(
  options: RetryOptions<Eff>,
  body: ScopeBody<Eff, Ret> & PlainReturn<Ret>,
): OutcomePromise<ScopedExit<DirectError<Eff>, Ret>> {
  return delegable(runRetry(options, body))
}

async function runRetry<Eff extends ScopedStep, Ret>(
  options: RetryOptions<Eff>,
  body: ScopeBody<Eff, Ret>,
): Promise<ScopedExit<DirectError<Eff>, Ret>> {
  let trace: TraceNode | undefined
  let cause: number | undefined
  try {
    const { attempts, on, backoffMs: delay = 0, signal } = options
    if (!Number.isSafeInteger(attempts) || attempts < 1)
      return toRejectedLeft(
        new RangeError('Expected a positive safe integer number of attempts'),
      )
    const backoffMs = milliseconds(delay)
    const invalid = checkDelay(backoffMs)
    if (invalid) return invalid
    const tags: readonly string[] = on
    trace = traceOf(signal)?.task('retry', body)
    for (let n = 1; ; n++) {
      if (signal?.aborted) break
      const attempt = trace?.child('attempt', n, cause)
      const scope = new Scope(signal, attempt)
      const result = await runScoped(body, scope)
      cause = attempt?.ended
      if (result._tag === 'Right' || n === attempts) {
        trace?.end(result, cause)
        return result
      }
      const tag = domainTag(result.error)
      // A successful body can leave a lone typed release failure. Its
      // tag may be identical to a retryable failure from the body.
      if (
        tag === undefined ||
        tag === 'AllFailed' ||
        tag === 'ChecksFailed' ||
        !tags.includes(tag) ||
        scope.currentCleanupFailures().length ||
        hasRecordedCleanup(result)
      ) {
        trace?.end(result, cause)
        return result
      }
      if (signal?.aborted) break
      if (backoffMs) {
        const wait = trace?.child('backoff', undefined, cause)
        await pause(backoffMs, signal)
        wait?.end(signal?.aborted ? left(aborted(signal.reason)) : undefined)
        cause = wait?.ended
      }
    }
    const failure = left(aborted(signal.reason))
    trace?.cancel(failure)
    trace?.end(failure)
    return failure
  } catch (cause) {
    const failure = toRejectedLeft(cause)
    trace?.end(failure)
    return failure
  }
}

/**
 * Request cancellation when the time budget expires. The exit waits for cleanup.
 *
 * @param options - Budget `ms` in milliseconds or a `Temporal.Duration` and optional parent `signal`.
 * @param body - Async generator receiving the time-limited signal.
 *
 * @example
 * ```ts
 * const result = await deadline({ ms: Temporal.Duration.from({ seconds: 1 }) }, async function* (s) {
 *   return yield* s.fork(() => right(1))
 * })
 * ```
 */
const deadlineWithObserver: typeof deadline = /* @__PURE__ */ withObserver(
  deadline,
  runDeadline,
)
export { deadlineWithObserver as deadline }
/**
 * Repeat a scope for selected error tags. Every attempt closes before the next starts.
 *
 * @param options - Total `attempts`, tags in `on`, optional `signal` and `backoffMs` in milliseconds or a `Temporal.Duration`.
 * @param body - Generator factory run in each fresh scope.
 *
 * @example
 * ```ts
 * const result = await retry({ attempts: 3, on: ["Busy"] }, async function* () {
 *   return yield* left({ _tag: "Busy" })
 * })
 * ```
 */
const retryWithObserver: typeof retry = /* @__PURE__ */ withObserver(
  retry,
  runRetry,
)
export { retryWithObserver as retry }
