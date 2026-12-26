import type { ResourceStack } from './scope-resource.ts'

import { incident, type Incident } from './async.ts'
import {
  type AllFailed,
  type ScopedError,
  siblingSettled,
  toRejectedLeft,
  aborted,
} from './async.ts'
import { left, type Left } from './either.ts'
import {
  Resource,
  type OpenError,
  type CloseError,
  type ResourceValue,
} from './resource.ts'
import {
  cleanupFailuresFromOutcome,
  leftFromCleanupFailures,
  transfer,
  transferIncident,
  withSuppressed,
} from './scope-cleanup.ts'
import { Scope } from './scope.ts'

type Description = Resource<unknown, unknown, unknown>
type Failures<T extends readonly Description[]> = {
  -readonly [K in keyof T]: ScopedError<OpenError<T[K]>, CloseError<T[K]>>
}
type First<T extends readonly Description[]> = Resource<
  AllFailed<Failures<T>>,
  ResourceValue<T[number]>,
  CloseError<T[number]>
>

// A factory can launch work whose error isn't part of its return type.
// Before selection that failure disqualifies this branch. Afterwards it
// interrupts the owner, even while the losers are still unwinding.
/**
 * Isolate a speculative acquisition until selection. A subsequent child
 * failure interrupts the owner of the winning branch.
 *
 * @param parent - Scope requesting the winner.
 * @param path - Active shared dependencies.
 * @param index - Original position in the candidate list.
 *
 * @example
 * ```ts
 * const local = resource(() => new DisposableStack())
 * const remote = resource(() => new AsyncDisposableStack())
 * const preferred = resource.first([local, remote])
 * ```
 */
class Candidate extends Scope {
  readonly path: readonly object[]
  inherited?: Incident<unknown>[]
  selectedBy: Scope | undefined
  lateFailure?: unknown

  constructor(parent: Scope, path: readonly object[], index: number) {
    super(parent.signal, parent.trace?.child('resource.candidate', index))
    this.path = path
  }

  get cleanup() {
    const local = this.currentCleanupFailures()
    return this.inherited ? [...this.inherited, ...local] : local
  }

  override failDependent(result: Left<unknown>, cause?: number): void {
    if (this.closing || this.currentFailure()) return
    const failure = left(transfer(result.error))
    const parent = this.selectedBy
    this.fail(
      failure,
      undefined,
      parent ? undefined : cleanupFailuresFromOutcome(result, 'cleanup'),
      cause,
    )
    if (!parent) return
    if (parent.closing) this.lateFailure = failure.error
    else parent.failDependent(failure, cause)
  }

  async finish(): Promise<Left<unknown> | undefined> {
    this.selectedBy = undefined
    this.trace?.close(this.currentFailure())
    const failure = await this.close()
    this.trace?.end(failure)
    return failure
  }
}

// The parent stack reverses returned failures on close. Keep the order
// within a retained graph and keep its failure list flat.
function retainFailures(
  stack: ResourceStack,
  failures: readonly Incident<unknown>[],
) {
  if (!failures.length) return
  const returned = (stack.returnedFailures ??= [])
  for (let i = failures.length - 1; i >= 0; i--) returned.push(failures[i]!)
}

/**
 * Open candidates concurrently in isolated scopes. Keep the first successful
 * graph alive in the caller and drain the others before returning its value.
 * Failed cleanup prevents delivery. If none opens, AllFailed preserves input order.
 *
 * @param choices - Candidates in the order used to report failures.
 *
 * @example
 * ```ts
 * const local = resource(() => new DisposableStack())
 * const remote = resource(() => new AsyncDisposableStack())
 * const preferred = resource.first([local, remote])
 * ```
 */
export function first<const T extends readonly Description[]>(
  choices: T,
): First<T> {
  return new Resource({
    async acquire(parent: Scope) {
      if (!parent.beginAcquisition())
        return { done: false, value: left(aborted(parent.signal.reason)) }
      try {
        // A shared description normally detects cycles inside one cache.
        // Speculation crosses caches, so check only the active ancestor path.
        if (parent instanceof Candidate && parent.path.includes(choices))
          return {
            done: false,
            value: toRejectedLeft(
              new TypeError('Circular speculative acquisition'),
            ),
          }
        return await race(parent, choices, Array.from(choices))
      } catch (cause) {
        return { done: false, value: toRejectedLeft(cause) }
      } finally {
        parent.endAcquisition()
      }
    },
  })
}

async function race(
  parent: Scope,
  identity: object,
  sources: readonly Description[],
) {
  const path =
    parent instanceof Candidate ? [...parent.path, identity] : [identity]
  const candidates = sources.map((_, i) => new Candidate(parent, path, i))
  let winner: { owner: Candidate; value: unknown } | undefined
  const errors = await Promise.all(
    candidates.map(async (owner, i) => {
      const search = owner.trace?.child('resource.first', i)
      const step = await Resource.open(owner, sources[i]!)
      const failed =
        owner.currentFailure() ?? (step.done ? undefined : step.value)
      if (!failed && !winner && !parent.signal.aborted) {
        winner = { owner, value: step.value }
        owner.selectedBy = parent
        search?.end()
        for (const other of candidates)
          if (other !== owner && !other.closing)
            other.abort(siblingSettled, search?.ended)
        return
      }
      search?.end(failed)
      return (await owner.finish())?.error
    }),
  )

  const cleanup: Incident<unknown>[] = []
  let origin: number | undefined
  for (const owner of candidates) {
    if (owner === winner?.owner) continue
    const failures = owner.cleanup
    if (!cleanup.length && failures.length) origin = owner.trace?.releaseFailure
    cleanup.push(...failures)
  }
  const interrupted = parent.currentFailure()
  if (parent.closing) {
    // A manually started acquisition outlived its caller. The parent
    // generator never yielded its error types. Join before ending the open.
    if (winner) {
      await winner.owner.finish()
      cleanup.push(...winner.owner.cleanup)
      if (winner.owner.lateFailure)
        cleanup.push(incident(winner.owner.lateFailure))
    }
    parent.appendCleanupFailures(cleanup.map(transferIncident))
    return {
      done: false as const,
      value: interrupted ?? left(aborted(parent.signal.reason)),
    }
  }
  if (interrupted && cleanup.length) {
    const stack = parent.resourceStack()
    stack.defer(() => retainFailures(stack, cleanup))
  }
  if (winner) {
    // Retain the entire graph, including its private cache and children.
    // Install the disposer before checking cancellation or loser failures.
    retainWinner(parent, winner.owner)
  }
  if (interrupted) return { done: false as const, value: interrupted }
  // An outer search may recover this entire failed branch. Its teardown
  // is still owed even when the ordered errors are no longer returned.
  if (parent instanceof Candidate && cleanup.length) {
    if (parent.inherited) parent.inherited.push(...cleanup)
    else parent.inherited = cleanup
    if (parent.trace && origin) parent.trace.releaseFailure ??= origin
  }
  if (!winner) {
    const result = left({ _tag: 'AllFailed', errors })
    return { done: false as const, value: withSuppressed(result, cleanup) }
  }
  const failure = leftFromCleanupFailures(cleanup)
  if (failure) {
    if (origin) parent.trace?.link(failure, origin)
    return { done: false as const, value: failure }
  }
  return { done: true as const, value: winner.value }
}

// A disposer created in race() can retain the entire candidate array via
// its lexical environment, even after every loser has closed.
function retainWinner(parent: Scope, owner: Candidate) {
  const stack = parent.resourceStack()
  stack.defer(async () => {
    await owner.finish()
    if (parent.trace && owner.trace?.releaseFailure)
      parent.trace.releaseFailure ??= owner.trace.releaseFailure
    retainFailures(stack, owner.currentCleanupFailures())
    if (owner.lateFailure) retainFailures(stack, [incident(owner.lateFailure)])
  })
}
