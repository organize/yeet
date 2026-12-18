import type {
  AcquiredValue,
  AcquisitionError,
  ExitError,
  OutcomeValue,
  ScopeSignal,
} from './async.ts'
import type { ResourceRelease } from './scope-resource.ts'
import type { Scope } from './scope.ts'

import { aborted } from './async.ts'
import { left, isEither, Left, type Either, type InferE } from './either.ts'

// A synchronous description delegates leaves to the caller's existing
// acquire operation. Composition itself never opens a nested scope.
type Open<E, R> = {
  acquire(
    owner: ScopeSignal,
  ): AsyncIterableIterator<Left<ExitError<E, unknown, unknown, R>>, unknown>
}

class Leaf implements Open<unknown, unknown> {
  readonly #open: (signal: ScopeSignal) => unknown
  readonly #close: ResourceRelease
  constructor(open: (signal: ScopeSignal) => unknown, close: ResourceRelease) {
    this.#open = open
    this.#close = close
  }
  acquire(owner: ScopeSignal): AsyncIterableIterator<Left<unknown>, unknown> {
    // Narrow the release to select the corresponding acquire overload.
    return typeof this.#close === 'function'
      ? owner.acquire(this.#open, this.#close)
      : owner.acquire(this.#open, this.#close)
  }
}

type Step<E, R> = Open<E, R> | Left<E>
type Errors<S> = S extends Open<infer E, any> ? E : InferE<S>
type Releases<S> = S extends Open<any, infer R> ? R : never

type Build<E, A, R> = () => Generator<Step<E, R>, A | Either<E, A>, unknown>

// A leaf suspends once. Keep only the pending operation per delegation,
// including when two scopes are opening the same resource concurrently.
class LeafIterator<E, A, R> implements Iterator<Open<E, R>, A, unknown> {
  #pending: Open<E, R> | undefined
  constructor(open: Open<E, R>) {
    this.#pending = open
  }
  next(value?: unknown): IteratorResult<Open<E, R>, A> {
    const open = this.#pending
    if (!open) return { done: true, value: value as A }
    this.#pending = undefined
    return { done: false, value: open }
  }
}

/** A lazy description. Each delegation creates a fresh iterator. */
export class Resource<E, A, R = never> {
  readonly #source: Build<E, A, R> | Open<E, R>
  constructor(source: Build<E, A, R> | Open<E, R>) {
    this.#source = source
  }

  [Symbol.iterator](): Iterator<Step<E, R>, A, unknown> {
    return typeof this.#source === 'function'
      ? compose(this.#source)
      : new LeafIterator(this.#source)
  }

  // At the root we can drive the builder directly. Only nested builders
  // need the synchronous wrapper to flatten their returned Either.
  static async *acquire(
    scope: Scope,
    description: Resource<unknown, unknown, unknown>,
  ): AsyncGenerator<Left<any>, unknown, unknown> {
    const owner = scope.signal
    if (stopped(scope)) return yield* left(aborted(owner.reason))
    const source = description.#source
    if (typeof source !== 'function') {
      const value = yield* source.acquire(owner)
      if (stopped(scope)) return yield* left(aborted(owner.reason))
      return value
    }
    const iterator = source()
    let step = iterator.next()
    try {
      while (!step.done) {
        if (step.value instanceof Left) return yield* step.value
        const value = yield* step.value.acquire(owner)
        if (stopped(scope)) return yield* left(aborted(owner.reason))
        step = iterator.next(value)
      }
      return isEither(step.value) ? yield* step.value : step.value
    } finally {
      if (!step.done) iterator.return(undefined)
    }
  }
}

function stopped(scope: Scope): boolean {
  return scope.closing || scope.signal.aborted
}

function* compose<E, A, R>(
  build: Build<E, A, R>,
): Generator<Step<E, R>, A, unknown> {
  const result = yield* build()
  return isEither(result) ? yield* result : result
}

/** Combine descriptions and synchronous Either guards in acquisition order. */
export function resource<S extends Step<any, any>, A>(
  build: () => Generator<S, A, unknown>,
): Resource<Errors<S> | InferE<A>, OutcomeValue<A>, Releases<S>>
/** Describe an acquisition with ordinary void cleanup. */
export function resource<const T>(
  open: (signal: ScopeSignal) => T,
  close: (value: AcquiredValue<T>) => void | PromiseLike<void>,
): Resource<AcquisitionError<T>, AcquiredValue<T>>
/** Preserve a typed cleanup error separately from acquisition errors. */
export function resource<
  const T,
  const R extends Either<unknown, void> | PromiseLike<Either<unknown, void>>,
>(
  open: (signal: ScopeSignal) => T,
  options: { readonly release: (value: AcquiredValue<T>) => R },
): Resource<AcquisitionError<T>, AcquiredValue<T>, AcquisitionError<R>>
export function resource(
  open: (signal: ScopeSignal) => unknown,
  close?: ResourceRelease,
): Resource<unknown, unknown, unknown> {
  return new Resource(
    close === undefined
      ? (open as Build<unknown, unknown, unknown>)
      : new Leaf(open, close),
  )
}
