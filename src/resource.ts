import type {
  AcquiredValue,
  AcquisitionError,
  ExitError,
  DirectError,
  DisposableResult,
  OutcomeValue,
  ScopeSignal,
} from './async.ts'
import type { Delegation } from './iteration.ts'
import type { Scope } from './scope.ts'

import { aborted, toRejectedLeft, rejected } from './async.ts'
import { left, isEither, Left, type Either } from './either.ts'
import {
  inputKeys,
  namedValues,
  type NamedInputs,
  type NamedMember,
} from './named-inputs.ts'
import {
  finishOpening,
  type Started,
  type ResourceRelease,
} from './scope-resource.ts'

// A synchronous description delegates leaves to the caller's existing
// acquire operation. Composition itself never opens a nested scope.
type Open<E, R> = {
  acquire(
    scope: Scope,
    parent?: Pending,
  ): AsyncIterableIterator<Left<ExitError<E, unknown, unknown, R>>, unknown>
}

class Leaf implements Open<unknown, unknown> {
  readonly #open: (signal: ScopeSignal) => unknown
  readonly #close: ResourceRelease
  constructor(open: (signal: ScopeSignal) => unknown, close: ResourceRelease) {
    this.#open = open
    this.#close = close
  }
  acquire(scope: Scope): AsyncIterableIterator<Left<unknown>, unknown> {
    const owner = scope.signal
    // Narrow the release to select the corresponding acquire overload.
    return typeof this.#close === 'function'
      ? owner.acquire(this.#open, this.#close)
      : owner.acquire(this.#open, this.#close)
  }
}

// A nested description delegates synchronously to its parent. Ask the
// root driver for its signal before invoking a one-argument factory.
const ownerSignal: unique symbol = Symbol('ownerSignal')
type Step<E, R> = Open<E, R> | Left<E> | typeof ownerSignal | Started
type Errors<S> = S extends Open<infer E, any> ? E : DirectError<S>
type Releases<S> = S extends Open<any, infer R> ? R : never

type Builder<E, A, R> = Generator<Step<E, R>, A | Either<E, A>, unknown>
type Build<E, A, R> = (
  owner: ScopeSignal,
) => Builder<E, A, R> | DisposableResult | PromiseLike<DisposableResult>

// Synchronous generators are builders even on runtimes where generators
// implement Disposable. Wrap a generator in right() to acquire it as data.
function isBuilder<E, A, R>(
  value: ReturnType<Build<E, A, R>>,
): value is Builder<E, A, R> {
  return (
    Symbol.iterator in value &&
    'next' in value &&
    'throw' in value &&
    'return' in value
  )
}

function start<E, A, R>(
  factory: Build<E, A, R>,
  owner: ScopeSignal,
): Builder<E, A, R> | Started {
  try {
    const value = factory(owner)
    return isBuilder(value) ? value : { factory, pending: value }
  } catch (cause) {
    return { factory, pending: Promise.reject(cause) }
  }
}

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

  /** Open once per owning scope, including concurrent requests for this description. */
  shared(): Resource<E, Awaited<A>, R> {
    return this.#source instanceof Shared
      ? (this as Resource<E, Awaited<A>, R>)
      : new Resource<E, Awaited<A>, R>(new Shared(this))
  }

  [Symbol.iterator](): Delegation & Iterator<Step<E, R>, A, unknown> {
    return typeof this.#source === 'function'
      ? compose(this.#source)
      : new LeafIterator(this.#source)
  }

  // At the root we can drive the builder directly. Only nested builders
  // need the synchronous wrapper to flatten their returned Either.
  static async *acquire(
    scope: Scope,
    description: Resource<unknown, unknown, unknown>,
    parent?: Pending,
  ): AsyncGenerator<Left<any>, unknown, unknown> {
    const owner = scope.signal
    if (stopped(scope)) return yield* left(aborted(owner.reason))
    const source = description.#source
    if (typeof source !== 'function') {
      const value = yield* source.acquire(scope, parent)
      if (stopped(scope)) return yield* left(aborted(owner.reason))
      return value
    }
    const iterator = start(source, owner)
    if (!('next' in iterator)) {
      const result = await finishOpening(scope, iterator)
      if (!result.done) return yield* result.value
      if (stopped(scope)) return yield* left(aborted(owner.reason))
      return result.value
    }
    let step = iterator.next()
    try {
      while (!step.done) {
        if (step.value instanceof Left) return yield* step.value
        let value: unknown
        if (step.value === ownerSignal) value = owner
        else if ('factory' in step.value) {
          const result = await finishOpening(scope, step.value)
          if (!result.done) return yield* result.value
          value = result.value
        } else value = yield* step.value.acquire(scope, parent)
        if (stopped(scope)) return yield* left(aborted(owner.reason))
        step = iterator.next(value)
      }
      return isEither(step.value) ? yield* step.value : step.value
    } finally {
      if (!step.done) iterator.return(undefined)
    }
  }
  // Drive one branch in the original scope. An acquisition yields at most
  // one failure. Close a suspended builder so its finally blocks run too.
  static async open(
    scope: Scope,
    description: Description,
    parent?: Pending,
  ): Promise<Result> {
    try {
      if (stopped(scope))
        return {
          done: false,
          value: scope.currentFailure() ?? left(aborted(scope.signal.reason)),
        }
      const source = description.#source
      // A group consumes the result directly. Only a builder needs the
      // generator driver that translates its synchronous steps.
      if (source instanceof Shared) return await source.join(scope, parent)
      const iterator =
        typeof source === 'function'
          ? Resource.acquire(scope, description, parent)
          : source.acquire(scope, parent)
      const result = await iterator.next()
      if (!result.done) {
        scope.fail(result.value)
        await iterator.return?.(undefined)
      }
      return result
    } catch (cause) {
      const failure = toRejectedLeft(cause)
      if (scope.currentFailure()) {
        if (!Object.is(scope.signal.reason, cause))
          scope.appendCleanupFailures([rejected(cause)])
      } else scope.fail(failure)
      return { done: false, value: failure }
    }
  }
}

function stopped(scope: Scope): boolean {
  return scope.closing || scope.signal.aborted
}

function* compose<E, A, R>(
  build: Build<E, A, R>,
): Generator<Step<E, R>, A, unknown> {
  const signal = (yield ownerSignal) as ScopeSignal
  const iterator = start(build, signal)
  if (!('next' in iterator)) return (yield iterator) as A
  const result = yield* iterator
  return isEither(result) ? yield* result : result
}

type Description = Resource<unknown, unknown, unknown>
type Result = IteratorResult<Left<unknown>, unknown>

// A branch can depend on several other pending descriptions in parallel.
// Follow only active waits, including cycles between independently started roots.
export type Pending = { result: Promise<Result>; waits?: Set<Pending> }
function reaches(from: Pending, target: Pending): boolean {
  if (from === target) return true
  if (!from.waits) return false
  const visit = new Set(from.waits)
  for (const node of visit) {
    if (node === target) return true
    if (node.waits) for (const next of node.waits) visit.add(next)
  }
  return false
}

class Shared {
  readonly #source: Description
  constructor(source: Description) {
    this.#source = source
  }
  async *acquire(
    scope: Scope,
    parent?: Pending,
  ): AsyncGenerator<Left<any>, unknown, unknown> {
    const result = await this.join(scope, parent)
    if (!result.done) return yield* result.value
    return result.value
  }

  // oxlint-disable-next-line typescript/promise-function-async -- all callers can use the same pending result.
  join(scope: Scope, parent?: Pending): Promise<Result> {
    const cache = scope.sharedResources()
    let node = cache.get(this)
    if (!node) {
      // Publish before entering user code, even for a synchronous builder.
      const { promise, resolve } = Promise.withResolvers<Result>()
      node = { result: promise }
      cache.set(this, node)
      if (parent) (parent.waits ??= new Set()).add(node)
      resolve(Resource.open(scope, this.#source, node))
    } else if (parent) {
      if (reaches(node, parent)) {
        const failure = toRejectedLeft(
          new TypeError('Circular shared resource dependency'),
        )
        scope.fail(failure)
        return Promise.resolve({ done: false, value: failure })
      }
      ;(parent.waits ??= new Set()).add(node)
    }
    if (!parent) return node.result
    return node.result.then((result) => {
      parent.waits?.delete(node)
      return result
    })
  }
}

class Parallel {
  readonly #inputs: object
  constructor(inputs: object) {
    this.#inputs = inputs
  }
  async *acquire(
    scope: Scope,
    parent?: Pending,
  ): AsyncGenerator<Left<any>, unknown, unknown> {
    const inputs = this.#inputs
    const keys = Array.isArray(inputs) ? undefined : inputKeys(inputs)
    // Read getters before launching any work, so a throwing getter cannot
    // leave an unjoined branch. Promise.all observes only settled results.
    const sources: Description[] = keys
      ? keys.map((k) => Reflect.get(inputs, k) as Description)
      : Array.from(inputs as Description[])
    const results = await Promise.all(
      // oxlint-disable-next-line typescript/promise-function-async -- open already observes rejection.
      sources.map((source) => Resource.open(scope, source, parent)),
    )
    const failure = scope.currentFailure()
    if (failure) return yield* failure
    const values = results.map((result) => result.value)
    return keys ? namedValues(keys, values) : values
  }
}

type Member<T> = T extends readonly unknown[] ? T[number] : NamedMember<T>
export type OpenError<D> = D extends Resource<infer E, any, any> ? E : never
export type CloseError<D> = D extends Resource<any, any, infer R> ? R : never
export type ResourceValue<D> =
  D extends Resource<any, infer A, any> ? Awaited<A> : never

/** Combine descriptions and synchronous Either guards in acquisition order. */
export function resource<S extends Step<any, any>, A>(
  build: (signal: ScopeSignal) => Generator<S, A, unknown>,
): Resource<Errors<S> | DirectError<A>, OutcomeValue<A>, Releases<S>>
/** Acquire a disposable lazily using the owning scope's disposal stack. */
export function resource<const T extends DisposableResult>(
  factory: (signal: ScopeSignal) => Exclude<T, Generator> | PromiseLike<T>,
): Resource<AcquisitionError<T>, AcquiredValue<T>>
/** Open independent descriptions concurrently in the same scope. */
export function resource<
  const T extends object & { [K in keyof T]: Description },
>(
  inputs: NamedInputs<T>,
): Resource<
  OpenError<Member<T>>,
  { -readonly [K in keyof T]: ResourceValue<T[K]> },
  CloseError<Member<T>>
>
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
  open: ((signal: ScopeSignal) => unknown) | object,
  close?: ResourceRelease,
): Resource<unknown, unknown, unknown> {
  if (typeof open !== 'function')
    return new Resource<unknown, unknown, unknown>(new Parallel(open))
  return new Resource(
    close === undefined
      ? (open as Build<unknown, unknown, unknown>)
      : new Leaf(open as (signal: ScopeSignal) => unknown, close),
  )
}
