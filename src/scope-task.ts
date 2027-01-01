import type { ScopedStep } from './iteration.ts'
import type { Result } from './request.ts'
import type { Scope } from './scope.ts'

import {
  incident,
  type DirectError,
  type Exit,
  type ForkEachTask,
  type ScopeSignal,
  type ScopeTask,
  rejected,
  toRejectedLeft,
} from './async.ts'
import { cancelTimer, timer } from './clock.ts'
import { isPrimitive, pendingValue, RESUME } from './delegable-promise.ts'
import {
  type Either,
  type InferA,
  isEither,
  Left,
  left,
  right,
} from './either.ts'
import { drainAsync, finishEither } from './generator.ts'
import { Suspension, Spawn, reply } from './request.ts'
import { stopped, stoppedResult, type Pending } from './resource.ts'
import {
  cleanupFailuresFromOutcome,
  isCancellation,
  transfer,
  withSuppressed,
} from './scope-cleanup.ts'
import {
  Acquisition,
  invoke,
  beginOpening,
  settleAcquisition,
  deliver,
  endOpening,
  failedAcquisition,
} from './scope-resource.ts'

// Infer both channels from the same iterator slots as yield*. A fork's
// join supplies the exit directly, without allocating a delegation cursor.
type DirectFork<Eff extends ScopedStep, Ret> = AsyncIterable<Eff, Ret> & {
  join(): Promise<
    Either<DirectError<Eff>, NoInfer<Ret> | PromiseLike<NoInfer<Ret>>>
  >
}

export type AnyEither = Either<unknown, unknown>
export type ScopeOutcome = AnyEither | PromiseLike<AnyEither>

// Keep generator inference on the iterator slots and infer the entire
// return union before awaiting it. Inferring Out | PromiseLike<Out>
// separately can discard a synchronous hit alongside a pending miss.
export type ScopeBody<
  Eff extends ScopedStep,
  Ret,
  Out extends ScopeOutcome = ScopeOutcome,
> =
  | ((
      signal: ScopeSignal,
    ) => AsyncGenerator<Eff, Ret, unknown> | DirectFork<Eff, Ret>)
  | ((signal: ScopeSignal) => Out)

// Only one callback signature contributes candidates. The other type
// parameters stay at their constraints.
export type ScopeStep<Eff, Out> = ScopedStep extends Eff ? Awaited<Out> : Eff
export type ScopeValue<Eff, Ret, Out> = ScopedStep extends Eff
  ? Awaited<InferA<Out>>
  : Ret

// Keep the timer callback's captured state out of untimed scope frames.
function scopeTimer(scope: Scope, ms: number) {
  return timer(scope.signal, 'deadline', ms, () =>
    scope.fail(left({ _tag: 'Timeout', ms })),
  )
}

export async function runScoped<Eff extends ScopedStep, Ret>(
  body: ScopeBody<Eff, Ret> | AsyncGenerator<Eff, Ret, unknown>,
  scope: Scope,
  ms?: number,
  // Builders borrow the scope. A shared builder also carries its place
  // in the dependency graph across every suspension.
  builder?: Pending | null,
): Promise<Either<any, any>> {
  const ownsScope = builder === undefined
  const trace = scope.trace
  let result: Either<any, any> | undefined
  let closeFailure: Left<any> | undefined
  let timeout: ReturnType<typeof timer> | undefined
  try {
    if (ms !== undefined) timeout = scopeTimer(scope, ms)
    const gen =
      typeof body === 'function'
        ? (scope.currentFailure() ?? body(scope.signal))
        : body
    if (gen instanceof Left && gen === scope.currentFailure()) result = gen
    // A Right provides next() too, as its own completed sync iterator.
    else if (!('next' in gen) || !('return' in gen)) {
      // A fork must be claimed before it settles. Its own observer already
      // records interrupted failures, unlike an ordinary outcome promise.
      const fork = 'join' in gen && !('then' in gen)
      const exit = await scope.observe(fork ? gen.join() : gen)
      if (!isEither(exit))
        result = toRejectedLeft(new TypeError('Expected a scope outcome'))
      else if (exit._tag === 'Left') {
        result = scope.settled()
        if (result === undefined) result = exit
        else if (!fork) scope.recordInterrupted(exit)
      } else {
        const raw = exit.value
        if (isPrimitive(raw)) {
          await RESUME
          result = scope.settled() ?? exit
        } else {
          const settled = await raw
          result =
            scope.settled() ?? (Object.is(raw, settled) ? exit : right(settled))
        }
      }
    } else {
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
        const next = await (ownsScope ? scope.observe(pending) : pending)
        const interrupted = ownsScope ? scope.settled() : scope.currentFailure()
        if (interrupted) {
          const late = next.value
          if (late instanceof Left && late !== interrupted)
            scope.recordInterrupted(late)
          result = interrupted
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
        if (eff._tag === 'Owned') {
          const spawn = eff instanceof Spawn
          if (
            !(spawn || eff instanceof Acquisition) ||
            !Suspension.claim(eff)
          ) {
            result = toRejectedLeft(new TypeError('Invalid scope step'))
            break
          }
          // Keep the factory await in this frame, just as driveBuilder does
          // for synchronous descriptions. Both use the same release registration.
          let step: Result
          if (spawn) step = scope.startDependent(eff.task)
          else if (typeof eff.factory !== 'function')
            step = await Acquisition.open(
              scope,
              eff.factory,
              builder ?? undefined,
            )
          else {
            const trace = beginOpening(scope, eff.factory)
            if (trace instanceof Left) {
              result = trace
              break
            }
            try {
              const raw = invoke(eff.factory, scope.signal)
              const opening = pendingValue(raw)
              const opened = settleAcquisition(
                scope,
                opening ? await opening : raw,
                eff.release,
                trace,
              )
              step =
                opened instanceof Promise
                  ? deliver(scope, await opened)
                  : opened
            } catch (cause) {
              step = failedAcquisition(scope, cause, trace)
            } finally {
              endOpening(scope, trace)
            }
          }
          if (!step.done) {
            result = step.value
            break
          }
          value = reply(eff, step)
        } else value = eff.value
        hasValue = true
      }
      if (!completed && result._tag === 'Left') {
        const closed = await gen.return(undefined as Ret)
        if (!closed.done || closed.value instanceof Left) {
          const failures = await drainAsync(gen, closed)
          result = withSuppressed(
            result,
            failures.map((error) => incident(transfer(error))),
          )
        }
      }
    }
  } catch (cause) {
    if (!ownsScope && scope.currentFailure())
      return failedAcquisition(scope, cause).value
    const primary = result ?? scope.currentFailure()
    if (primary?._tag === 'Left') {
      // An interrupted operation may reject with the signal's own reason.
      // Only a distinct failure adds a cleanup defect.
      result =
        scope.signal.aborted && isCancellation(cause, scope.signal.reason)
          ? primary
          : withSuppressed(primary, [incident(rejected(cause))])
    } else result = toRejectedLeft(cause)
  } finally {
    if (timeout !== undefined) cancelTimer(timeout)
    if (ownsScope) {
      trace?.close(result)
      closeFailure = await scope.close(result?._tag === 'Right')
    }
  }
  if (!ownsScope) return result
  const outcome = finishScope(scope, result, closeFailure)
  trace?.end(outcome)
  return outcome
}

// A generator can start a dependent task and register handles on this
// owner. Join the whole opening, including awaits outside acquire().
export async function driveAsyncBuilder(
  owner: Scope,
  build: AsyncGenerator<ScopedStep, unknown, unknown>,
  parent?: Pending,
): Promise<IteratorResult<Left<any>, unknown>> {
  if (stopped(owner) || !owner.beginAcquisition()) return stoppedResult(owner)
  try {
    const result = await runScoped(build, owner, undefined, parent ?? null)
    if (result instanceof Left) {
      if (owner.currentFailure()) owner.recordInterrupted(result)
      return { done: false, value: owner.currentFailure() ?? result }
    }
    return deliver(owner, result.value)
  } catch (cause) {
    return failedAcquisition(owner, cause)
  } finally {
    owner.endAcquisition()
  }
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
    await childScope.close(result._tag === 'Right'),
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

  const cleanupFailures = cleanupFailuresFromOutcome(result, childScope.signal)
  return cleanupFailures.length === 0
    ? (failure as Exit<E, A>)
    : (withSuppressed(failure, cleanupFailures) as Exit<E, A>)
}
