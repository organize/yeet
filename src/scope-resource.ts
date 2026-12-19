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
export type Started = { factory: Factory; pending: unknown }

// Disposable descriptions can distinguish a builder from a factory only
// after invocation. Always join that work, even if it just triggered abort.
// oxlint-disable-next-line typescript/promise-function-async -- reuse the acquisition promise.
export function finishOpening(
  owner: Scope,
  started: Started,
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
  readonly #factory: Factory | Started
  readonly #release: ResourceRelease | undefined

  constructor(
    owner: Scope,
    factory: Factory | Started,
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
      this.#pending = this.#run()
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

  async #run(): Promise<IteratorResult<Left<any>, any>> {
    const open = this.#factory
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
      let result: unknown
      try {
        // Await a native promise directly. A synchronous throw still crosses
        // the same microtask boundary as a rejection before we check abort.
        let pending: unknown
        if (typeof open === 'function') {
          try {
            pending = open(this.#owner.signal)
          } catch (cause) {
            pending = Promise.reject(cause)
          }
        } else pending = open.pending
        result = await pending
      } catch (cause) {
        const failure = toRejectedLeft(cause)
        acquisition?.end(failure)
        const dominant = dominantFailure(this.#owner)
        if (dominant !== undefined) {
          this.#owner.appendCleanupFailures([failure.error])
          return this.#fail(dominant)
        }
        this.#owner.fail(failure)
        return this.#fail(failure)
      }

      const dominant = dominantFailure(this.#owner)
      if (result instanceof Left) {
        acquisition?.end(result)
        if (dominant !== undefined) return this.#fail(dominant)
        this.#owner.fail(result)
        return this.#fail(result)
      }

      const resource = result instanceof Right ? result.value : result
      try {
        this.#owner.registerResource(resource, this.#release, acquisition)
        acquisition?.end()
      } catch (cause) {
        const registrationFailure = toRejectedLeft(cause)
        acquisition?.end(registrationFailure)
        const current = dominantFailure(this.#owner)
        if (current !== undefined) {
          this.#owner.appendCleanupFailures([registrationFailure.error])
          return this.#fail(current)
        }
        this.#owner.fail(registrationFailure)
        return this.#fail(registrationFailure)
      }

      const after = dominantFailure(this.#owner)
      if (after !== undefined) return this.#fail(after)

      this.#finished = true
      return this.#stopRequested ? done() : { done: true, value: resource }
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
      return Resource.acquire(owner, factory)
    return new AcquisitionIterator(owner, () =>
      toRejectedLeft(
        new TypeError('signal.acquire() requires a resource factory'),
      ),
    )
  }
  if (release !== undefined && typeof release !== 'function') {
    // Capture once, before the resource can be opened.
    try {
      const callback = release.release
      if (typeof callback !== 'function')
        throw new TypeError('signal.acquire() release must be a function')
      release = { release: callback }
    } catch (cause) {
      return new AcquisitionIterator(owner, () => toRejectedLeft(cause))
    }
  }
  return new AcquisitionIterator(owner, factory, release)
}
