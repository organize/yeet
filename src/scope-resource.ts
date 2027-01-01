import type { Scope } from './scope.ts'
import type { TraceNode } from './trace-context.ts'

import { incident, type Incident } from './async.ts'
import {
  aborted,
  rejected,
  type Acquire,
  type ScopeSignal,
  toRejectedLeft,
} from './async.ts'
import { pendingValue } from './delegable-promise.ts'
import { isEither, type Either, Left, Right, left } from './either.ts'
import { blockedStep } from './generator.ts'
import { Request, Suspension, reply, type Result } from './request.ts'
import {
  Resource,
  type Pending,
  type Builder,
  stopped,
  stoppedResult,
} from './resource.ts'
import { isCancellation, transfer, withSuppressed } from './scope-cleanup.ts'

type ReleaseResult = Either<unknown, void>
export type TypedRelease = (
  resource: any,
) => ReleaseResult | PromiseLike<ReleaseResult>
export type VoidRelease = (resource: any) => void | PromiseLike<void>
export type ResourceRelease = VoidRelease | { readonly release: TypedRelease }
export type ResourceStack = AsyncDisposableStack & {
  shared?: Map<object, Pending>
  returnedFailures?: Incident<unknown>[]
}

// Keep the wrapper off the ordinary adopt() path. A returned Left is
// data. Throws and rejections still follow native stack disposal rules.
export function registerTypedRelease(
  stack: ResourceStack,
  resource: unknown,
  release: TypedRelease,
  acquisition?: TraceNode,
): void {
  stack.adopt(resource, async (value) => {
    const operation = acquisition?.release(release)
    try {
      const result = await release(value)
      if (result instanceof Left) {
        ;(stack.returnedFailures ??= []).push(incident(result.error))
        operation?.end(result)
      } else operation?.end()
    } catch (cause) {
      operation?.reject()
      throw cause
    }
  })
}

type Factory = (signal: ScopeSignal) => unknown
export type Leaf = { open: Factory; close: ResourceRelease }
export type Started = { open: Factory; pending: unknown }

type Input = Factory | Leaf | Started

/**
 * Defer opening until delegation and register cleanup with the owner.
 *
 * @param factory - Opener or reusable description.
 * @param release - Optional cleanup for a direct opener.
 *
 * @example
 * ```ts
 * await scoped(async function* () {
 *   const stack = yield* acquire(() => new DisposableStack())
 * })
 * ```
 */
export class Acquisition extends Request {
  readonly factory: Factory | Resource<unknown, unknown, unknown>
  readonly release: ResourceRelease | undefined

  constructor(
    factory: Factory | Resource<unknown, unknown, unknown>,
    release?: ResourceRelease,
  ) {
    super()
    this.factory = factory
    this.release = release
  }

  static open(
    owner: Scope,
    description: Resource<unknown, unknown, unknown>,
    parent?: Pending,
  ): Promise<Result> {
    const opening = Resource.begin(owner, description, parent)
    return 'open' in opening ? Acquisition.#run(owner, opening) : opening
  }

  static async #run(owner: Scope, input: Leaf | Started): Promise<Result> {
    let release: ResourceRelease | undefined
    if ('close' in input) {
      try {
        release = snapshotRelease(input.close)
      } catch (cause) {
        return { done: false, value: toRejectedLeft(cause) }
      }
    }
    const trace = beginOpening(owner, input)
    if (trace && trace instanceof Left) return { done: false, value: trace }
    try {
      let result = settleAcquisition(
        owner,
        await invoke(input, owner.signal),
        release,
        trace,
      )
      if (result instanceof Promise) result = deliver(owner, await result)
      return result
    } catch (cause) {
      return failedAcquisition(owner, cause, trace)
    } finally {
      endOpening(owner, trace)
    }
  }
}

// Keep the await in the builder's frame. Calling the standalone async
// driver here would add a promise and a microtask to each dependency.
// Both drivers share the synchronous phases on either side of the await.
export async function driveBuilder(
  scope: Scope,
  iterator: Builder<unknown, unknown, unknown>,
  parent?: Pending,
): Promise<Result> {
  try {
    let step = iterator.next()
    while (!step.done) {
      const request = step.value
      if (request instanceof Left) {
        return closeBuilder(iterator, request)
      }
      if (!Suspension.claim(request))
        throw new TypeError('Invalid resource step')
      const input = request.input
      if (input === undefined) {
        if (stopped(scope)) {
          return closeBuilder(iterator, stoppedResult(scope).value)
        }
        step = iterator.next(
          reply(request, { done: true, value: scope.signal }),
        )
        continue
      }
      let result: Result | Promise<unknown>
      if ('open' in input) {
        const release =
          'close' in input ? snapshotRelease(input.close) : undefined
        const trace = beginOpening(scope, input)
        if (trace && trace instanceof Left) return closeBuilder(iterator, trace)
        try {
          const raw = invoke(input, scope.signal)
          const opening = pendingValue(raw)
          result = settleAcquisition(
            scope,
            opening ? await opening : raw,
            release,
            trace,
          )
          if (result instanceof Promise) result = deliver(scope, await result)
        } catch (cause) {
          result = failedAcquisition(scope, cause, trace)
        } finally {
          endOpening(scope, trace)
        }
      } else result = await input.acquire(scope, parent)
      if (!result.done) {
        return closeBuilder(iterator, result.value)
      }
      if (stopped(scope)) {
        return closeBuilder(iterator, stoppedResult(scope).value)
      }
      step = iterator.next(reply(request, result))
    }
    let value = step.value
    if (isEither(value)) {
      if (value._tag === 'Left') return { done: false, value }
      value = value.value
    }
    // The caller already awaits this builder. Only a promised handle
    // needs an additional suspension before delivery.
    const pending = pendingValue(value)
    return deliver(scope, pending ? await pending : value)
  } catch (cause) {
    // An interrupted builder can still reject while the owner unwinds.
    const failure = scope.currentFailure()
      ? failedAcquisition(scope, cause).value
      : toRejectedLeft(cause)
    return closeBuilder(iterator, failure)
  }
}

function closeBuilder(
  iterator: Builder<unknown, unknown, unknown>,
  primary: Left<unknown>,
): Result {
  let result = primary
  try {
    let step = iterator.return(undefined)
    while (!step.done) {
      // Never start new dependencies once the builder has failed.
      result = withSuppressed(result, [
        incident(
          step.value instanceof Left
            ? transfer(step.value.error)
            : blockedStep(),
        ),
      ])
      step = iterator.return(undefined)
    }
    if (step.value instanceof Left)
      result = withSuppressed(result, [incident(transfer(step.value.error))])
  } catch (cause) {
    result = withSuppressed(result, [incident(rejected(cause))])
  }
  return { done: false, value: result }
}

// An already-started disposable may have triggered cancellation itself.
// Only an unopened factory can be skipped. Both paths join late results.
export function beginOpening(
  owner: Scope,
  input: Input,
): TraceNode | Left<unknown> | undefined {
  if (typeof input === 'function' || !('pending' in input)) {
    const failure = dominantFailure(owner)
    if (failure) return failure
  }
  if (!owner.beginAcquisition()) return left(aborted(owner.signal.reason))
  return owner.trace?.task(
    'acquire',
    typeof input === 'function' ? input : input.open,
  )
}

export function endOpening(owner: Scope, trace?: TraceNode): void {
  owner.endAcquisition()
  if (trace && !trace.ended) trace.reject()
}

// Keep direct and composed opens on the same error and registration paths.
// A synchronous throw crosses the same await boundary as a rejection.
export function invoke(input: Input, signal: ScopeSignal): unknown {
  if (typeof input !== 'function' && 'pending' in input) return input.pending
  const open = typeof input === 'function' ? input : input.open
  try {
    return open(signal)
  } catch (cause) {
    return Promise.reject(cause)
  }
}

export function failedAcquisition(
  owner: Scope,
  cause: unknown,
  trace?: TraceNode,
): IteratorYieldResult<Left<unknown>> {
  const dominant = dominantFailure(owner)
  // A losing factory can reject with the signal's reason. Recording that
  // as failed cleanup would disqualify an otherwise healthy winner.
  if (dominant && isCancellation(cause, owner.signal.reason)) {
    if (!trace?.ended) trace?.end(dominant)
    return { done: false, value: dominant }
  }
  const failure = toRejectedLeft(cause)
  if (!trace?.ended) trace?.end(failure)
  if (dominant) owner.appendCleanupFailures([incident(failure.error)])
  else owner.fail(failure)
  return { done: false, value: dominant ?? failure }
}

export function settleAcquisition(
  owner: Scope,
  result: unknown,
  release?: ResourceRelease,
  trace?: TraceNode,
): Result | Promise<unknown> {
  if (result instanceof Left) {
    const dominant = dominantFailure(owner)
    trace?.end(result)
    if (dominant) owner.recordInterrupted(result)
    else owner.fail(result)
    return { done: false, value: dominant ?? result }
  }
  // Registration is mandatory even for a late success after cancellation.
  const wrapped = result instanceof Right
  const resource = wrapped ? result.value : result
  if (release && !trace) owner.adopt(resource, release)
  else {
    const stack = owner.resourceStack()
    if (release && typeof release !== 'function')
      registerTypedRelease(stack, resource, release.release, trace)
    else if (trace) trace.register(stack, resource, release)
    else stack.use(resource as Disposable)
  }
  trace?.end()
  // Cleanup owns the original payload, even when cancellation wins
  // before the handle is ready. Keep the opening joined until it settles.
  if (wrapped) {
    const pending = pendingValue(resource)
    if (pending) return pending
  }
  return deliver(owner, resource)
}

export function deliver(owner: Scope, resource: unknown): Result {
  const after = dominantFailure(owner)
  return after ? { done: false, value: after } : { done: true, value: resource }
}

function snapshotRelease(release: ResourceRelease): ResourceRelease {
  if (typeof release === 'function') return release
  const callback = release.release
  if (typeof callback !== 'function')
    throw new TypeError('acquire() release must be a function')
  return { release: callback }
}

function dominantFailure(owner: Scope): Left<any> | undefined {
  const existing = owner.currentFailure()
  if (existing !== undefined) return existing
  const signal = owner.signal
  if (!signal.aborted) return undefined

  const cancellation = left(aborted(signal.reason))
  owner.fail(cancellation, signal.reason)
  return owner.currentFailure() ?? cancellation
}

function acquireResource(
  factory: Factory,
  release?: ResourceRelease,
): Acquisition {
  if (typeof factory !== 'function') {
    return new Acquisition(() =>
      toRejectedLeft(new TypeError('acquire() requires a resource factory')),
    )
  }
  if (release !== undefined && typeof release !== 'function') {
    // Capture once, before the resource can be opened.
    try {
      release = snapshotRelease(release)
    } catch (cause) {
      return new Acquisition(() => toRejectedLeft(cause))
    }
  }
  return new Acquisition(factory, release)
}

/** Open a resource in the scope that delegates this step.
 * Cleanup runs when that scope closes, even if the request was prepared elsewhere.
 * Delegate once. Keep a resource description for repeated acquisitions.
 *
 * @param factory - A function that opens the resource.
 * @param release - Cleanup callback or an object with a typed release.
 * @example
 * ```ts
 * await scoped(async function* () {
 *   const stack = yield* acquire(() => new DisposableStack())
 *   stack.defer(() => console.log("closed"))
 * })
 * ```
 */
export const acquire: Acquire = acquireResource as Acquire
