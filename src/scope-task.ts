import type { ScopedStep } from './iteration.ts'
import type { Scope } from './scope.ts'

import {
  type Exit,
  type ForkEachTask,
  type ScopeSignal,
  type ScopeTask,
  rejected,
  toRejectedLeft,
} from './async.ts'
import { cancelTimer, timer } from './clock.ts'
import { type Either, Left, left } from './either.ts'
import { drainAsync, finishEither } from './generator.ts'
import {
  cleanupFailuresFromOutcome,
  transfer,
  withSuppressed,
} from './scope-cleanup.ts'

export type ScopeBody<Eff extends ScopedStep, Ret> = (
  signal: ScopeSignal,
) => AsyncGenerator<Eff, Ret, unknown>

export async function runScoped<Eff extends ScopedStep, Ret>(
  body: ScopeBody<Eff, Ret> | AsyncGenerator<Eff, Ret, unknown>,
  scope: Scope,
  ms?: number,
): Promise<Either<any, any>> {
  const trace = scope.trace
  let result: Either<any, any> | undefined
  let closeFailure: Left<any> | undefined
  let timeout: ReturnType<typeof timer> | undefined
  try {
    if (ms !== undefined)
      timeout = timer(scope.signal, 'deadline', ms, () =>
        scope.fail(left({ _tag: 'Timeout', ms })),
      )
    const gen = typeof body === 'function' ? body(scope.signal) : body
    let value: unknown
    let hasValue = false
    let completed = false

    // oxlint-disable-next-line typescript/no-unnecessary-condition
    while (true) {
      const existing = scope.currentFailure()
      if (existing !== undefined) {
        result = existing
        break
      }

      const pending = hasValue ? gen.next(value) : gen.next()
      const next = await scope.waitForStep(pending)
      if (isScopeFailure(next)) {
        const settled = await pending
        // A delegated scope can finish unwinding after cancellation won
        // this step. Retain its cleanup defects without duplicating those
        // already recorded by owned children.
        const late = settled.value
        if (
          late instanceof Left &&
          late !== next &&
          late !== scope.currentFailure()
        ) {
          const recorded = scope.currentCleanupFailures()
          scope.appendCleanupFailures(
            cleanupFailuresFromOutcome(late, true).filter(
              (error) => !recorded.includes(error),
            ),
          )
        }
        result = next
        break
      }

      if (next.done) {
        completed = true
        result = finishEither(next.value)
        break
      }

      const eff = next.value
      if (eff._tag === 'Left') {
        result = eff
        break
      }
      value = eff.value
      hasValue = true
    }
    if (!completed && result._tag === 'Left') {
      const closed = await gen.return(undefined as Ret)
      if (!closed.done || closed.value instanceof Left) {
        const failures = await drainAsync(gen, closed)
        result = withSuppressed(result, failures.map(transfer))
      }
    }
  } catch (cause) {
    const primary = result ?? scope.currentFailure()
    if (primary?._tag === 'Left') {
      // An interrupted operation may reject with the signal's own reason.
      // Only a distinct failure adds a cleanup defect.
      result =
        scope.signal.aborted && Object.is(cause, scope.signal.reason)
          ? primary
          : withSuppressed(primary, [rejected(cause)])
    } else result = toRejectedLeft(cause)
  } finally {
    if (timeout !== undefined) cancelTimer(timeout)
    trace?.close(result)
    closeFailure = await scope.close()
  }
  const outcome = finishScope(scope, result, closeFailure)
  trace?.end(outcome)
  return outcome
}

// A synchronous throw must cross the same await as an immediate outcome.
// Otherwise a throwing sibling can jump ahead of an earlier forkRace winner.
function invokeTask<E, A>(
  task: ScopeTask<E, A> | ForkEachTask<any, E, A>,
  signal: ScopeSignal,
  item: unknown,
  index: number,
) {
  try {
    return index === -1
      ? (task as ScopeTask<E, A>)(signal)
      : (task as ForkEachTask<unknown, E, A>)(item, signal, index)
  } catch (cause) {
    return toRejectedLeft(cause)
  }
}

export async function runScopedTask<E, A>(
  childScope: Scope,
  task: ScopeTask<E, A> | ForkEachTask<any, E, A>,
  item?: unknown,
  index = -1,
): Promise<Exit<E, A>> {
  let result: Exit<E, A>

  try {
    const taskResult = await invokeTask(task, childScope.signal, item, index)
    // The generator driver owns teardown. Returning here avoids closing
    // the same worker again through the ordinary callback path below.
    if (Symbol.asyncIterator in taskResult)
      return runScoped(taskResult, childScope)
    result = finishScopedTaskResult(childScope, taskResult as Exit<E, A>)
  } catch (cause) {
    result = finishScopedTaskResult(
      childScope,
      toRejectedLeft(cause) as Exit<E, A>,
    )
  }

  const trace = childScope.trace
  const ownedFailure = childScope.currentFailure()
  trace?.close(result)
  const outcome = finishScope(
    childScope,
    result,
    await childScope.close(),
    ownedFailure,
  )
  trace?.end(outcome)
  return outcome
}

// A child's own failure already includes its recorded cleanup defects after
// close. An independent body failure stays primary and receives them once.
function finishScope<E, A>(
  scope: Scope,
  result: Exit<E, A>,
  closeFailure: Left<any> | undefined,
  ownedFailure?: Left<any>,
): Exit<E, A> {
  if (closeFailure === undefined || closeFailure === result) return result
  if (result === ownedFailure || result._tag === 'Right') return closeFailure
  const cleanup = scope.currentCleanupFailures()
  return withSuppressed(
    result,
    cleanup.length ? cleanup : cleanupFailuresFromOutcome(closeFailure),
  )
}

function finishScopedTaskResult<E, A>(
  childScope: Scope,
  result: Exit<E, A>,
): Exit<E, A> {
  const failure = childScope.currentFailure()
  if (failure === undefined) return result
  if (failure === result) return result
  if (result._tag === 'Right') return failure as Exit<E, A>

  const cleanupFailures = cleanupFailuresFromOutcome(result)
  return cleanupFailures.length === 0
    ? (failure as Exit<E, A>)
    : (withSuppressed(failure, cleanupFailures) as Exit<E, A>)
}

function isScopeFailure<Eff, Ret>(
  result: IteratorResult<Eff, Ret> | Left<any>,
): result is Left<any> {
  return !('done' in result)
}
