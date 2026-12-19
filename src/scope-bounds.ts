import {
  type OutcomeValue,
  type ScopedExit,
  type Rejected,
  aborted,
  toRejectedLeft,
} from './async.ts'
import { cancelTimer, timer } from './clock.ts'
import { type Either, type Left, left } from './either.ts'
import {
  delegable,
  withObserver,
  type OutcomePromise,
} from './outcome-promise.ts'
import { domainTag, type DomainTag } from './recover.ts'
import { hasRecordedCleanup } from './scope-cleanup.ts'
import { runScoped, type ScopeBody } from './scope-task.ts'
import { Scope, type GeneratorErrors } from './scope.ts'
import { traceOf, type TraceNode } from './trace-context.ts'

/** The scope's own time budget expired. */
export type Timeout = { readonly _tag: 'Timeout'; readonly ms: number }

function checkDelay(ms: number): Left<Rejected> | undefined {
  if (!Number.isInteger(ms) || ms < 0 || ms > 2_147_483_647)
    return toRejectedLeft(
      new RangeError('Expected an integer delay between 0 and 2147483647 ms'),
    )
  return undefined
}

/** Abort on expiry and wait for the scope to finish unwinding. */
// oxlint-disable-next-line typescript/promise-function-async
function deadline<Eff extends Either<any, any>, Ret>(
  options: { readonly ms: number; readonly signal?: AbortSignal },
  body: ScopeBody<Eff, Ret>,
): OutcomePromise<
  ScopedExit<Timeout | GeneratorErrors<Eff, Ret>, OutcomeValue<Ret>>
> {
  return delegable(runDeadline(options, body))
}

// oxlint-disable-next-line typescript/promise-function-async
function runDeadline<Eff extends Either<any, any>, Ret>(
  options: { readonly ms: number; readonly signal?: AbortSignal },
  body: ScopeBody<Eff, Ret>,
): Promise<ScopedExit<Timeout | GeneratorErrors<Eff, Ret>, OutcomeValue<Ret>>> {
  try {
    const { ms, signal } = options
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

// oxlint-disable-next-line typescript/promise-function-async
function pause(ms: number, signal?: AbortSignal): Promise<void> {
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
type RetryTag<Eff, Ret> =
  Either<any, any> extends Eff
    ? string
    : Exclude<DomainTag<GeneratorErrors<Eff, Ret>>, AggregateTag>

type RetryOptions<Eff, Ret> = {
  readonly attempts: number
  readonly on: readonly RetryTag<Eff, Ret>[]
  readonly backoffMs?: number
  readonly signal?: AbortSignal
}

/** Retry selected primary domain failures after each scope closes. */
// oxlint-disable-next-line typescript/promise-function-async
function retry<Eff extends Either<any, any>, Ret>(
  options: RetryOptions<Eff, Ret>,
  body: ScopeBody<Eff, Ret>,
): OutcomePromise<ScopedExit<GeneratorErrors<Eff, Ret>, OutcomeValue<Ret>>> {
  return delegable(runRetry(options, body))
}

async function runRetry<Eff extends Either<any, any>, Ret>(
  options: RetryOptions<Eff, Ret>,
  body: ScopeBody<Eff, Ret>,
): Promise<ScopedExit<GeneratorErrors<Eff, Ret>, OutcomeValue<Ret>>> {
  let trace: TraceNode | undefined
  let cause: number | undefined
  try {
    const { attempts, on, backoffMs = 0, signal } = options
    if (!Number.isSafeInteger(attempts) || attempts < 1)
      return toRejectedLeft(
        new RangeError('Expected a positive safe integer number of attempts'),
      )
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

const deadlineWithObserver: typeof deadline = /* @__PURE__ */ withObserver(
  deadline,
  runDeadline,
)
export { deadlineWithObserver as deadline }
const retryWithObserver: typeof retry = /* @__PURE__ */ withObserver(
  retry,
  runRetry,
)
export { retryWithObserver as retry }
