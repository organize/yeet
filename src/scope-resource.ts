import type { Scope } from './scope.ts'
import type { TraceNode } from './trace-context.ts'

import { aborted, type ScopeSignal, toRejectedLeft } from './async.ts'
import { type Either, Left, Right, left } from './either.ts'
import { Resource, type Pending } from './resource.ts'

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
export type Started = { factory: Factory; pending: unknown }

// Disposable descriptions can distinguish a builder from a factory only
// after invocation. Always join that work, even if it just triggered abort.
// oxlint-disable-next-line typescript/promise-function-async -- reuse the acquisition promise.
export function finishOpening(
  owner: Scope,
  started: Started | Leaf,
): Promise<IteratorResult<Left<unknown>, unknown>> {
  return new AcquisitionIterator(owner, started).next()
}

class AcquisitionIterator implements AsyncIterableIterator<
  Left<any>,
  any,
  unknown
> {
  #pending: Promise<IteratorResult<Left<any>, any>> | undefined
  // A failed acquisition yields once and then completes.
  #finished = false
  #stopRequested = false
  readonly #owner: Scope
  readonly #factory:
    | Factory
    | Started
    | Leaf
    | Resource<unknown, unknown, unknown>
  readonly #release: ResourceRelease | undefined

  constructor(
    owner: Scope,
    factory: Factory | Started | Leaf | Resource<unknown, unknown, unknown>,
    release?: ResourceRelease,
  ) {
    this.#owner = owner
    this.#factory = factory
    this.#release = release
  }

  [Symbol.asyncIterator](): this {
    return this
  }

  // oxlint-disable-next-line typescript/promise-function-async
  next(): Promise<IteratorResult<Left<any>, any>> {
    if (this.#finished) {
      return Promise.resolve(done())
    }
    if (this.#pending === undefined) {
      let factory = this.#factory
      if (typeof factory !== 'function' && factory instanceof Resource) {
        const opening = Resource.begin(this.#owner, factory)
        if (!('pending' in opening || 'open' in opening))
          return (this.#pending = opening)
        factory = opening
      }
      this.#pending = this.#run(factory)
      return this.#pending
    }
    return this.#pending.then(done)
  }

  async return(value?: any): Promise<IteratorReturnResult<any>> {
    this.#stopRequested = true
    if (this.#pending !== undefined) await this.#pending
    this.#finished = true
    return { done: true, value }
  }

  async throw(cause?: unknown): Promise<IteratorResult<Left<any>, any>> {
    this.#stopRequested = true
    if (this.#pending !== undefined) await this.#pending
    this.#finished = true
    throw cause
  }

  async #run(
    input: Factory | Started | Leaf,
  ): Promise<IteratorResult<Left<any>, any>> {
    let release = this.#release
    const leaf = typeof input !== 'function' && 'open' in input
    const open = leaf ? input.open : input
    if (leaf) {
      try {
        release = snapshotRelease(input.close)
      } catch (cause) {
        return this.#fail(toRejectedLeft(cause))
      }
    }
    if (typeof open === 'function') {
      const before = dominantFailure(this.#owner)
      if (before !== undefined) return this.#fail(before)
    }
    if (!this.#owner.beginAcquisition()) {
      return this.#fail(left(aborted(this.#owner.signal.reason)))
    }
    const acquisition = this.#owner.trace?.task(
      'acquire',
      typeof open === 'function' ? open : open.factory,
    )
    try {
      let result: Result
      try {
        const raw = await invoke(open, this.#owner.signal)
        result = settleAcquisition(this.#owner, raw, release, acquisition)
        // The release owns the raw payload. The description's outer async
        // boundary presents Awaited<A>, even for Right<Promise<A>>.
        if (leaf && result.done && raw instanceof Right)
          result.value = await result.value
      } catch (cause) {
        result = failedAcquisition(this.#owner, cause, acquisition)
      }
      this.#finished = true
      return this.#stopRequested && result.done ? done() : result
    } finally {
      // A revoked proxy can fail during outcome inspection, before registration.
      if (acquisition && !acquisition.ended) acquisition.reject()
      this.#owner.endAcquisition()
    }
  }

  #fail(failure: Left<any>): IteratorYieldResult<Left<any>> {
    this.#finished = true
    return { done: false, value: failure }
  }
}

type Result = IteratorResult<Left<unknown>, unknown>

// Keep direct and composed opens on the same error and registration paths.
// A synchronous throw crosses the same await boundary as a rejection.
export function invoke(open: Factory | Started, signal: ScopeSignal): unknown {
  if (typeof open !== 'function') return open.pending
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
  const failure = toRejectedLeft(cause)
  trace?.end(failure)
  const dominant = dominantFailure(owner)
  if (dominant) {
    owner.appendCleanupFailures([failure.error])
    return { done: false, value: dominant }
  }
  owner.fail(failure)
  return { done: false, value: failure }
}

export function settleAcquisition(
  owner: Scope,
  result: unknown,
  release?: ResourceRelease,
  trace?: TraceNode,
): Result {
  const dominant = dominantFailure(owner)
  if (result instanceof Left) {
    trace?.end(result)
    if (!dominant) owner.fail(result)
    return { done: false, value: dominant ?? result }
  }
  // Registration is mandatory even for a late success after cancellation.
  const resource = result instanceof Right ? result.value : result
  owner.registerResource(resource, release, trace)
  trace?.end()
  const after = dominantFailure(owner)
  return after ? { done: false, value: after } : { done: true, value: resource }
}

export function snapshotRelease(release: ResourceRelease): ResourceRelease {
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
