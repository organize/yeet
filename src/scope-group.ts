import type { Scope, ScopedTaskHandle } from './scope.ts'

import {
  type ScopeTask,
  type Exit,
  type Rejected,
  aborted,
  siblingSettled,
  toRejectedLeft,
} from './async.ts'
import { type Left, left, right } from './either.ts'
import { inputKeys, namedValues } from './named-inputs.ts'
import { delegable, type OutcomePromise } from './outcome-promise.ts'
import {
  cleanupFailuresFromOutcome,
  cleanupFailuresFromSettledChildren,
  leftFromCleanupFailures,
  recordReleaseOutcome,
  withSuppressed,
} from './scope-cleanup.ts'

// oxlint-disable-next-line typescript/promise-function-async
export function forkGroup(
  owner: Scope,
  mode: 'forkAll' | 'forkFirst' | 'forkRace',
  tasks:
    | readonly ScopeTask<any, any>[]
    | Record<PropertyKey, ScopeTask<any, any>>,
): OutcomePromise<Exit<any, any>> {
  if (owner.currentFailure() !== undefined)
    return delegable(Promise.resolve(left(aborted(owner.signal.reason))))
  let length: number
  let keys: (string | symbol)[] | undefined
  try {
    if (mode === 'forkAll' && !Array.isArray(tasks)) {
      keys = inputKeys(tasks)
      length = keys.length
    } else length = (tasks as readonly ScopeTask<any, any>[]).length
  } catch (cause) {
    return delegable(Promise.resolve(toRejectedLeft(cause)))
  }
  if (length === 0) {
    if (mode === 'forkAll')
      return delegable(Promise.resolve(right(keys ? {} : [])))
    const empty =
      mode === 'forkFirst'
        ? left({ _tag: 'AllFailed', errors: [] })
        : toRejectedLeft(
            new TypeError('signal.forkRace() requires at least one task'),
          )
    return delegable(Promise.resolve(empty))
  }

  const trace = owner.trace
  const handles: (ScopedTaskHandle<any, any> | undefined)[] = []
  let collected: unknown[] | undefined
  let earlierCleanup: Rejected[] | undefined
  let remaining = length
  let settled = false
  const pending = new Promise<Exit<any, any>>((resolve) => {
    for (let index = 0; index < length; index++) {
      let handle: ScopedTaskHandle<any, any>
      try {
        const key = keys?.[index]
        const task = (tasks as Record<PropertyKey, ScopeTask<any, any>>)[
          key ?? index
        ]!
        handle = owner.startScopedTask(
          task,
          trace?.task(mode, task, index, key),
        )
      } catch (cause) {
        // A getter can fail after earlier siblings have started. Join
        // those siblings before reporting the launch failure.
        settled = true
        void abortAndCollectScopedTasks(handles, cause).then((cleanup) =>
          resolve(withSuppressed(toRejectedLeft(cause), cleanup)),
        )
        return
      }
      handles[index] = handle
      void handle.promise.then((result) => {
        if (settled) return
        const winner = trace && handles[index]?.scope?.trace?.ended
        handles[index] = undefined
        // A task can return a proxied outcome. A getter failure here
        // must settle the group rather than reject an unobserved callback.
        let failure: Left<unknown> | undefined
        let payload: unknown
        try {
          if (result._tag === 'Left') {
            failure = result
            payload = result.error
          } else {
            payload = result.value
          }
        } catch (cause) {
          failure = toRejectedLeft(cause)
          payload = failure.error
        }
        if (
          (mode === 'forkAll' && !failure) ||
          (mode === 'forkFirst' && failure)
        ) {
          // Only cleanup failures survive a later win or cancellation.
          if (failure) {
            const errors = cleanupFailuresFromOutcome(failure, true)
            if (errors.length) (earlierCleanup ??= []).push(...errors)
          }
          collected ??= []
          collected[index] = payload
          if (--remaining > 0) return
          settled = true
          if (mode === 'forkAll')
            resolve(right(keys ? namedValues(keys, collected) : collected))
          else {
            const result = left({ _tag: 'AllFailed', errors: collected })
            // Keep the ordered slots intact. An interrupted or unjoined
            // search can transfer its cleanup through the same outcome.
            if (earlierCleanup) recordReleaseOutcome(result, earlierCleanup)
            resolve(result)
          }
          return
        }

        settled = true
        void abortAndCollectScopedTasks(
          handles,
          failure ? payload : siblingSettled(),
          winner,
        ).then((late) => {
          const cleanup = earlierCleanup ? [...earlierCleanup, ...late] : late
          if (owner.currentFailure()) {
            // Closing scopes already snapshot their outstanding children.
            // For an interrupted join, recover children that released before
            // cancellation and exclude late reports from the child observers.
            if (!owner.closing) {
              const recorded = owner.currentCleanupFailures()
              const early = failure && cleanupFailuresFromOutcome(failure, true)
              const failures = early?.length ? [...early, ...cleanup] : cleanup
              owner.appendCleanupFailures(
                failures.filter((error) => !recorded.includes(error)),
              )
            }
            resolve(left(aborted(owner.signal.reason)))
            return
          }
          if (failure) {
            const final = withSuppressed(failure, cleanup)
            if (final !== failure && winner !== undefined)
              trace?.link(final, winner)
            resolve(final)
          } else {
            const lost = leftFromCleanupFailures(cleanup)
            if (lost) recordReleaseOutcome(lost, cleanup)
            resolve(lost ?? result)
          }
        })
      })
    }
  })
  return delegable(pending)
}

async function abortAndCollectScopedTasks(
  handles: readonly (ScopedTaskHandle<any, any> | undefined)[],
  reason: unknown,
  cause?: number,
): Promise<readonly Rejected[]> {
  const promises: Promise<Exit<any, any>>[] = []
  for (const handle of handles) {
    if (handle === undefined) continue

    handle.scope?.abort(reason, cause)
    promises.push(handle.promise)
  }

  if (promises.length === 0) return []
  return cleanupFailuresFromSettledChildren(await Promise.allSettled(promises))
}
