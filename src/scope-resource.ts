import type { ScopedStep } from './iteration.ts'
import type { Scope } from './scope.ts'
import type { TraceNode } from './trace-context.ts'

import { aborted, rejected, type ScopeSignal, toRejectedLeft } from './async.ts'
import { isEither, type Either, Left, Right, left } from './either.ts'
import { finishEither, runAsync } from './generator.ts'
import { pendingValue } from './outcome-promise.ts'
import {
  Resource,
  type Pending,
  type Builder,
  ownerSignal,
  stopped,
  stoppedResult,
} from './resource.ts'
import { isCancellation, transfer, withSuppressed } from './scope-cleanup.ts'

type ReleaseResult = Either<unknown, void>
type TypedRelease = (
  resource: any,
) => ReleaseResult | PromiseLike<ReleaseResult>
export type ResourceRelease =
  | ((resource: any) => void | PromiseLike<void>)
  | { readonly release: TypedRelease }
export type ResourceStack = AsyncDisposableStack & {
  shared?: Map<object, Pending>
  returnedFailures?: unknown[]
}

// Keep the wrapper off the ordinary adopt() path. A returned Left is
// data. Throws and rejections still follow native stack disposal rules.
function registerTypedRelease(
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
        ;(stack.returnedFailures ??= []).push(result.error)
        operation?.end(result)
      } else operation?.end()
    } catch (cause) {
      operation?.reject()
      throw cause
    }
  })
}

// A normal yield* completes on the first next(). Only manual readers
// asking again or interrupting acquisition need an empty terminal result.
function done(): IteratorReturnResult<undefined> {
  return { done: true, value: undefined }
}

type Factory = (signal: ScopeSignal) => unknown
export type Leaf = { open: Factory; close: ResourceRelease }
export type Started = { open: Factory; pending: unknown }

type Result = IteratorResult<Left<unknown>, unknown>
type Input = Factory | Leaf | Started

/**
 * Defer opening until the first pull and register cleanup with the owner.
 *
 * @param owner - Scope responsible for releasing the acquired value.
 * @param factory - Opener or reusable description.
 * @param release - Optional cleanup for a direct opener.
 *
 * @example
 * ```ts
 * await scoped(async function* (s) {
 *   const stack = yield* s.acquire(() => new DisposableStack())
 * })
 * ```
 */
export class AcquisitionIterator implements AsyncIterableIterator<
  Left<any>,
  any,
  unknown
> {
  #pending: Promise<Result> | undefined
  #state: 'ready' | 'opening' | 'stopping' | 'closed' = 'ready'
  readonly #owner: Scope
  readonly #factory: Factory | Resource<unknown, unknown, unknown>
  readonly #release: ResourceRelease | undefined

  constructor(
    owner: Scope,
    factory: Factory | Resource<unknown, unknown, unknown>,
    release?: ResourceRelease,
  ) {
    this.#owner = owner
    this.#factory = factory
    this.#release = release
  }

  [Symbol.asyncIterator](): this {
    return this
  }

  next(): Promise<IteratorResult<Left<any>, any>> {
    if (this.#state !== 'ready') {
      // A factory can pull its own cursor before the first next() has
      // returned a promise. Only an independent reader has work to join.
      return this.#pending && this.#state !== 'closed'
        ? this.#pending.then(done)
        : Promise.resolve(done())
    }
    this.#state = 'opening'
    const factory = this.#factory
    this.#pending =
      typeof factory === 'function'
        ? AcquisitionIterator.#run(this.#owner, factory, this)
        : AcquisitionIterator.open(this.#owner, factory, undefined, this)
    return this.#pending
  }

  async return(value?: any): Promise<IteratorReturnResult<any>> {
    this.#state = 'stopping'
    if (this.#pending !== undefined) await this.#pending
    this.#state = 'closed'
    return { done: true, value }
  }

  async throw(cause?: unknown): Promise<IteratorResult<Left<any>, any>> {
    this.#state = 'stopping'
    if (this.#pending !== undefined) await this.#pending
    this.#state = 'closed'
    throw cause
  }

  // Parallel branches have no public iterator to stop or resume.
  static open(
    owner: Scope,
    description: Resource<unknown, unknown, unknown>,
    parent?: Pending,
    cursor?: AcquisitionIterator,
  ): Promise<Result> {
    const opening = Resource.begin(owner, description, parent)
    return 'open' in opening
      ? AcquisitionIterator.#run(owner, opening, cursor)
      : opening
  }

  static async #run(
    owner: Scope,
    input: Input,
    cursor?: AcquisitionIterator,
  ): Promise<Result> {
    let release = cursor ? cursor.#release : undefined
    if (typeof input !== 'function' && 'close' in input) {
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
      return cursor && cursor.#state !== 'opening' && result.done
        ? done()
        : result
    } catch (cause) {
      return failedAcquisition(owner, cause, trace)
    } finally {
      if (cursor) cursor.#state = 'closed'
      endOpening(owner, trace)
    }
  }
}

// A generator can start a dependent task and register handles on this
// owner. Join the whole opening, including awaits outside acquire().
export async function driveAsyncBuilder(
  owner: Scope,
  build: (signal: ScopeSignal) => AsyncGenerator<ScopedStep, unknown, unknown>,
  parent?: Pending,
): Promise<IteratorResult<Left<any>, unknown>> {
  if (stopped(owner) || !owner.beginAcquisition()) return stoppedResult(owner)
  try {
    const iterator = build(parent ? owner.builderSignal(parent) : owner.signal)
    const result = await runAsync(iterator, {
      finish: finishEither,
      defect: (cause) =>
        owner.currentFailure()
          ? failedAcquisition(owner, cause).value
          : toRejectedLeft(cause),
    })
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
      const input = step.value
      if (input instanceof Left) {
        return closeBuilder(iterator, input)
      }
      if (input === ownerSignal) {
        if (stopped(scope)) {
          return closeBuilder(iterator, stoppedResult(scope).value)
        }
        step = iterator.next(scope.signal)
        continue
      }
      let result: Result | Promise<unknown>
      if ('open' in input) {
        const release =
          'close' in input ? snapshotRelease(input.close) : undefined
        const trace = beginOpening(scope, input)
        if (trace && trace instanceof Left) return closeBuilder(iterator, trace)
        try {
          result = settleAcquisition(
            scope,
            await invoke(input, scope.signal),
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
      step = iterator.next(result.value)
    }
    let value = step.value
    if (isEither(value)) {
      if (value._tag === 'Left') return { done: false, value }
      value = value.value
    }
    // Preserve the asynchronous boundary for returned values and thenables.
    return deliver(scope, await value)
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
      if (step.value instanceof Left)
        result = withSuppressed(result, [transfer(step.value.error)])
      step = iterator.return(undefined)
    }
    if (step.value instanceof Left)
      result = withSuppressed(result, [transfer(step.value.error)])
  } catch (cause) {
    result = withSuppressed(result, [rejected(cause)])
  }
  return { done: false, value: result }
}

// An already-started disposable may have triggered cancellation itself.
// Only an unopened factory can be skipped. Both paths join late results.
function beginOpening(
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

function endOpening(owner: Scope, trace?: TraceNode): void {
  owner.endAcquisition()
  if (trace && !trace.ended) trace.reject()
}

// Keep direct and composed opens on the same error and registration paths.
// A synchronous throw crosses the same await boundary as a rejection.
function invoke(input: Input, signal: ScopeSignal): unknown {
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
  if (dominant) owner.appendCleanupFailures([failure.error])
  else owner.fail(failure)
  return { done: false, value: dominant ?? failure }
}

function settleAcquisition(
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
  const stack = owner.resourceStack()
  if (release && typeof release !== 'function')
    registerTypedRelease(stack, resource, release.release, trace)
  else if (trace) trace.register(stack, resource, release)
  else if (release === undefined) stack.use(resource as Disposable)
  else stack.adopt(resource, release)
  trace?.end()
  // Cleanup owns the original payload, even when cancellation wins
  // before the handle is ready. Keep the opening joined until it settles.
  if (wrapped) {
    const pending = pendingValue(resource)
    if (pending) return pending
  }
  return deliver(owner, resource)
}

function deliver(owner: Scope, resource: unknown): Result {
  const after = dominantFailure(owner)
  return after ? { done: false, value: after } : { done: true, value: resource }
}

function snapshotRelease(release: ResourceRelease): ResourceRelease {
  if (typeof release === 'function') return release
  const callback = release.release
  if (typeof callback !== 'function')
    throw new TypeError('signal.acquire() release must be a function')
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

export function acquireResource(
  owner: Scope,
  factory: ((signal: ScopeSignal) => unknown) | Resource<any, any, any>,
  release?: ResourceRelease,
): AsyncIterableIterator<Left<any>, any> {
  if (typeof factory !== 'function') {
    if (factory instanceof Resource && release === undefined)
      return new AcquisitionIterator(owner, factory)
    return new AcquisitionIterator(owner, () =>
      toRejectedLeft(
        new TypeError('signal.acquire() requires a resource factory'),
      ),
    )
  }
  if (release !== undefined && typeof release !== 'function') {
    // Capture once, before the resource can be opened.
    try {
      release = snapshotRelease(release)
    } catch (cause) {
      return new AcquisitionIterator(owner, () => toRejectedLeft(cause))
    }
  }
  return new AcquisitionIterator(owner, factory, release)
}

// Only a description opened inside a shared async builder needs this
// edge. Ordinary acquisitions keep their original cursor and call path.
export function acquireDependency(
  owner: Scope,
  parent: Pending,
  input: Factory | Resource<any, any, any>,
  release?: ResourceRelease,
): AsyncIterableIterator<Left<any>, any> {
  if (
    typeof input === 'function' ||
    release !== undefined ||
    !(input instanceof Resource)
  )
    return acquireResource(owner, input, release)
  const dependency = new Resource<unknown, unknown, unknown>({
    acquire: (scope) => AcquisitionIterator.open(scope, input, parent),
  })
  return new AcquisitionIterator(owner, dependency)
}
