import type { Scope } from './scope.ts'

import { aborted, type ScopeSignal, toRejectedLeft } from './async.ts'
import { Left, Right, left } from './either.ts'

export type ResourceRelease = (resource: any) => void | PromiseLike<void>

class AcquisitionIterator implements AsyncIterableIterator<
  Left<any>,
  any,
  unknown
> {
  #pending: Promise<IteratorResult<Left<any>, any>> | undefined
  // A failed acquisition yields once and then completes.
  #finished = false
  #stopRequested = false
  readonly #done = { done: true, value: undefined } as const
  readonly #owner: Scope
  readonly #factory: (signal: ScopeSignal) => unknown
  readonly #release: ResourceRelease | undefined

  constructor(
    owner: Scope,
    factory: (signal: ScopeSignal) => unknown,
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
      return Promise.resolve(this.#done)
    }
    if (this.#pending === undefined) {
      this.#pending = this.#run()
      return this.#pending
    }
    return this.#pending.then(() => this.#done)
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
    const before = dominantFailure(this.#owner)
    if (before !== undefined) return this.#fail(before)

    if (!this.#owner.beginAcquisition()) {
      return this.#fail(left(aborted(this.#owner.signal.reason)))
    }
    const acquisition = this.#owner.trace?.task('acquire', this.#factory)
    try {
      let result: unknown
      try {
        // Await a native promise directly. A synchronous throw still crosses
        // the same microtask boundary as a rejection before we check abort.
        const factory = this.#factory
        let pending: unknown
        try {
          pending = factory(this.#owner.signal)
        } catch (cause) {
          pending = Promise.reject(cause)
        }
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
      return this.#stopRequested ? this.#done : { done: true, value: resource }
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
  factory: (signal: ScopeSignal) => unknown,
  release?: ResourceRelease,
): AcquisitionIterator {
  if (typeof factory !== 'function') {
    return new AcquisitionIterator(owner, () =>
      toRejectedLeft(
        new TypeError('signal.acquire() requires a resource factory'),
      ),
    )
  }
  if (release !== undefined && typeof release !== 'function') {
    return new AcquisitionIterator(owner, () =>
      toRejectedLeft(
        new TypeError('signal.acquire() release must be a function'),
      ),
    )
  }
  return new AcquisitionIterator(owner, factory, release)
}
