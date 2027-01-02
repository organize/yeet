import type { PlainReturn, ScopedStep } from './iteration.ts'

import {
  type DirectError,
  type ScopedExit,
  type Rejected,
  aborted,
  toRejectedLeft,
} from './async.ts'
import { cancelTimer, timer, milliseconds, type Delay } from './clock.ts'
import {
  delegable,
  pendingValue,
  withObserver,
  type DelegablePromise,
} from './delegable-promise.ts'
import { type Left, left } from './either.ts'
import { domainTag, type DomainTag } from './recover.ts'
import {
  runScoped,
  type ScopeBody,
  type AnyEither,
  type ScopeOutcome,
  type ScopeStep,
  type ScopeValue,
} from './scope-task.ts'
import { Scope } from './scope.ts'
import { traceOf, type TraceNode } from './trace-context.ts'

/** The scope's own time budget expired. */
export type Timeout = { readonly _tag: 'Timeout'; readonly ms: number }

type DeadlineOptions = { readonly ms: Delay; readonly signal?: AbortSignal }

function expired(trace: TraceNode | undefined): Promise<Left<Timeout>> {
  const result = left({ _tag: 'Timeout', ms: 0 })
  trace?.cancel(result)
  trace?.end(result)
  return Promise.resolve(result)
}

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
 * @param body - Return an Either or fork handle directly or asynchronously, or use an async generator.
 *
 * @example
 * ```ts
 * const exit = await deadline({ ms: 500 }, async function* (s) {
 *   const response = yield* attempt(() => fetch("https://example.org", { signal: s }))
 *   return response.status
 * })
 * ```
 */
function deadline<Eff extends ScopedStep, const Ret, Out extends ScopeOutcome>(
  options: DeadlineOptions,
  body: ScopeBody<Eff, Ret, Out> & PlainReturn<Ret>,
): DelegablePromise<
  ScopedExit<
    Timeout | DirectError<ScopeStep<Eff, Out>>,
    ScopeValue<Eff, Ret, Out>
  >
>
function deadline<Eff extends ScopedStep, Ret>(
  options: DeadlineOptions,
  body: ScopeBody<Eff, Ret>,
): DelegablePromise<ScopedExit<Timeout | DirectError<Eff>, Ret>> {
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
    if (signal?.aborted) {
      const failure = left(aborted(signal.reason))
      trace?.cancel(failure)
      trace?.end(failure)
      return Promise.resolve(failure)
    }
    if (ms === 0) return expired(trace)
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

// Aggregates can include cancellation, defects and failed releases.
type Retryable<E> = Exclude<DomainTag<E>, 'AllFailed' | 'ChecksFailed'>
type RetryTag<Eff> = AnyEither extends Eff
  ? string
  : Retryable<DirectError<Eff>>

// Index a closed union once instead of intersecting every handler with
// every failure. An open tag can match any key, so keep the full union.
type Tags<E> = [E] extends [{ readonly _tag: infer K extends string }]
  ? K
  : string
type RetryMap<E> =
  string extends Tags<E>
    ? Record<Retryable<E>, E>
    : { [Failure in E as Retryable<Failure>]: Failure }

type RetryHandlers<
  Eff,
  Errors = RetryMap<DirectError<Eff>>,
> = AnyEither extends Eff
  ? Record<string, (error: unknown) => Delay>
  : [keyof Errors] extends [never]
    ? never
    : {
        readonly [K in keyof Errors]?: (
          error: Errors[K] & { readonly _tag: K },
        ) => Delay
      }

type TimedStep<Eff, Budget> =
  | Eff
  | (Budget extends Delay ? Left<Timeout> : never)

type RetryOptions<Eff, Budget = Delay, Handlers = RetryHandlers<Eff>> = {
  readonly attemptMs?: Budget
  readonly attempts: number
  readonly signal?: AbortSignal
} & (
  | { readonly on: readonly RetryTag<Eff>[]; readonly backoffMs?: Delay }
  | {
      readonly on: readonly RetryTag<Eff>[] | NoInfer<Handlers>
      readonly backoffMs?: never
    }
)

// TypeScript checks an extracted policy before it has contextualized an
// inline worker's signal. Defer the payload check until the iterator or
// direct outcome supplies a candidate. An explicit unknown stays unknown.
type WorkerOptions<Eff, Out, Budget> = [ScopedStep, Out] extends [Eff, never]
  ? RetryOptions<AnyEither, Budget, object>
  : RetryOptions<TimedStep<ScopeStep<Eff, Out>, Budget>, Budget>

type RuntimeOptions = RetryOptions<ScopedStep>

function isTagList(on: RuntimeOptions['on']): on is readonly string[] {
  return Array.isArray(on)
}

// Keep dynamic policy evaluation out of the suspended retry frame.
// Undefined preserves the original failure. Zero retries immediately.
function retryDelay(
  on: RuntimeOptions['on'],
  error: unknown,
  backoffMs: number,
  signal: AbortSignal | undefined,
): number | Left<Rejected> | undefined {
  const tag = domainTag(error)
  if (tag === undefined || tag === 'AllFailed' || tag === 'ChecksFailed') return
  if (isTagList(on)) return on.includes(tag) ? backoffMs : undefined
  if (!Object.hasOwn(on, tag)) return
  if (signal?.aborted) return 0
  const decide = on[tag]
  if (!decide) return
  const delay = decide(error)
  // Untyped async handlers must not leak an unhandled rejection.
  if (typeof delay !== 'number') {
    const pending = pendingValue(delay)
    if (pending) {
      void pending.catch(() => {})
      return toRejectedLeft(new TypeError('Expected a synchronous retry delay'))
    }
  }
  const ms = milliseconds(delay)
  return checkDelay(ms) ?? ms
}

/**
 * Retry selected primary domain failures. Each attempt gets a fresh scope
 * and closes before the next one starts.
 *
 * @param body - Return an Either or fork handle directly or asynchronously, or use an async generator for each attempt.
 * @param options - Total `attempts`, optional parent `signal`, optional per-attempt budget `attemptMs` and `on`. Pass tags with a shared `backoffMs` or map each tag to a delay function.
 *
 * @example
 * ```ts
 * let busy = true
 * const exit = await retry(async function* () {
 *   if (busy) {
 *     busy = false
 *     yield* left({ _tag: "Busy" })
 *   }
 *   return "ready"
 * }, { attempts: 2, on: ["Busy"] })
 * ```
 */
function retry<
  Eff extends ScopedStep,
  const Ret,
  Out extends ScopeOutcome = never,
  Budget extends Delay | undefined = undefined,
>(
  body: ScopeBody<Eff, Ret, Out> & PlainReturn<Ret>,
  options: WorkerOptions<Eff, Out, Budget>,
): DelegablePromise<
  ScopedExit<
    DirectError<TimedStep<ScopeStep<Eff, Out>, Budget>>,
    ScopeValue<Eff, Ret, Out>
  >
>
function retry<Eff extends ScopedStep, Ret>(
  body: ScopeBody<Eff, Ret>,
  options: RuntimeOptions,
): DelegablePromise<ScopedExit<DirectError<Eff>, Ret>> {
  return delegable(runRetry(body, options))
}

async function runRetry<Eff extends ScopedStep, Ret>(
  body: ScopeBody<Eff, Ret>,
  options: RuntimeOptions,
): Promise<ScopedExit<DirectError<Eff>, Ret>> {
  let trace: TraceNode | undefined
  let cause: number | undefined
  try {
    const { attempts, attemptMs, on, backoffMs: delay, signal } = options
    if (!Number.isSafeInteger(attempts) || attempts < 1)
      return toRejectedLeft(
        new RangeError('Expected a positive safe integer number of attempts'),
      )
    const ms = attemptMs === undefined ? undefined : milliseconds(attemptMs)
    if (ms !== undefined) {
      const invalid = checkDelay(ms)
      if (invalid) return invalid
    }
    const backoffMs = delay === undefined ? 0 : milliseconds(delay)
    const invalid = checkDelay(backoffMs)
    if (invalid) return invalid
    if (delay !== undefined && !isTagList(on))
      return toRejectedLeft(new TypeError('Choose backoffMs or per-tag delays'))
    trace = traceOf(signal)?.task('retry', body)
    for (let n = 1; ; n++) {
      if (signal?.aborted) break
      const attempt = trace?.child('attempt', n, cause)
      const result =
        ms === 0
          ? await expired(attempt)
          : await runScoped(body, new Scope(signal, attempt), ms)
      cause = attempt?.ended
      if (result._tag === 'Right' || n === attempts) {
        trace?.end(result, cause)
        return result
      }
      const waitMs = retryDelay(on, result.error, backoffMs, signal)
      if (waitMs === undefined) {
        trace?.end(result, cause)
        return result
      }
      if (typeof waitMs !== 'number') {
        trace?.end(waitMs, cause)
        return waitMs
      }
      if (signal?.aborted) break
      if (waitMs) {
        const wait = trace?.child('backoff', undefined, cause)
        await pause(waitMs, signal)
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
 * @param body - Return an Either or fork handle directly or asynchronously, or use an async generator using the time-limited signal.
 *
 * @example
 * ```ts
 * const result = await deadline({ ms: Temporal.Duration.from({ seconds: 1 }) }, s =>
 *   s.fork(() => right(1))
 * )
 * ```
 */
const deadlineWithObserver: typeof deadline = /* @__PURE__ */ withObserver(
  deadline,
  runDeadline,
)
export { deadlineWithObserver as deadline }
/**
 * Repeat a scope for selected error tags. Each attempt closes before a
 * handler runs. A handler receives the matching failure and returns a delay
 * in milliseconds or a `Temporal.Duration`. Unlisted failures, failed cleanup
 * and the final attempt skip the handler. Invalid delays and handler defects
 * produce `Rejected`.
 *
 * Each `attemptMs` budget starts with the body and excludes backoff.
 * Include `Timeout` in `on` to retry an expired attempt. A parent deadline
 * still covers the entire operation, including waits between attempts.
 *
 * @param body - Return an Either or fork handle directly or asynchronously, or use an async generator in each fresh scope.
 * @param options - Total `attempts`, optional parent `signal`, optional per-attempt budget `attemptMs` and `on`. Pass tags with a shared `backoffMs` or map each tag to a delay function.
 *
 * @example
 * ```ts
 * async function* read() {
 *   return yield* left({ _tag: "Busy", retryAfter: 10 })
 * }
 * const result = await retry(read, {
 *   attempts: 3,
 *   on: { Busy: error => error.retryAfter },
 * })
 * ```
 */
const retryWithObserver: typeof retry = /* @__PURE__ */ withObserver(
  retry,
  runRetry,
)
export { retryWithObserver as retry }
