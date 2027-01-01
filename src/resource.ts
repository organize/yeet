import type {
  AcquiredValue,
  DelegatedValue,
  AcquisitionError,
  ExitError,
  DirectError,
  DisposableResult,
  ScopeSignal,
  ScopedResource,
  ScopedError,
} from './async.ts'
import type { Delegation, PlainReturn, ScopedStep, Owned } from './iteration.ts'
import type { Scope } from './scope.ts'

import { aborted, toRejectedLeft } from './async.ts'
import { pendingValue } from './delegable-promise.ts'
import { left, isEither, type Left, type Either } from './either.ts'
import {
  inputKeys,
  namedValues,
  type NamedInputs,
  type NamedMember,
} from './named-inputs.ts'
import { Suspension } from './request.ts'
import {
  type Leaf,
  Acquisition,
  driveBuilder,
  failedAcquisition,
  type Started,
  type ResourceRelease,
} from './scope-resource.ts'
import { driveAsyncBuilder } from './scope-task.ts'

// A synchronous description delegates leaves to the caller's existing
// acquire operation. Composition itself never opens a nested scope.
type Open<E, R> = {
  acquire(
    scope: Scope,
    parent?: Pending,
  ): Promise<IteratorResult<Left<ExitError<E, R>>, unknown>>
}

// A nested description delegates synchronously to its parent. Ask the
// root driver for its signal before invoking a one-argument factory.
type Step<E, R> = LeafIterator<E, unknown, R> | Left<E>

// Keep the driver's private instructions out of inferred generator signatures.
declare const request: unique symbol

/**
 * A dependency yielded by a synchronous resource builder.
 *
 * @typeParam E - Failures opening the dependency.
 * @typeParam R - Failures releasing it.
 *
 * @example
 * ```ts
 * const lease = resource(() => new DisposableStack())
 * function* build() { return yield* lease }
 * const nested = resource(build)
 * ```
 */
export type ResourceStep<out E, out R> = { readonly [request]: readonly [E, R] }
type Errors<S> = S extends ResourceStep<infer E, any> ? E : DirectError<S>
type Releases<S> = S extends ResourceStep<any, infer R> ? R : never

export type Builder<E, A, R> = Generator<Step<E, R>, A | Either<E, A>, unknown>
type AsyncBuilder = AsyncGenerator<ScopedStep, unknown, unknown>
type Build<E, A, R> = (
  owner: ScopeSignal,
) =>
  | Builder<E, A, R>
  | AsyncBuilder
  | DisposableResult
  | PromiseLike<DisposableResult>

// Generators are builders even on runtimes where they implement disposal.
// Wrap a generator in right() to acquire it as data.
function isBuilder<E, A, R>(
  value: ReturnType<Build<E, A, R>>,
): value is Builder<E, A, R> | AsyncBuilder {
  return (
    'next' in value &&
    (Symbol.iterator in value || Symbol.asyncIterator in value) &&
    'throw' in value &&
    'return' in value
  )
}

function start<E, A, R>(
  factory: Build<E, A, R>,
  owner: ScopeSignal,
): Builder<E, A, R> | AsyncBuilder | Started {
  try {
    const value = factory(owner)
    return isBuilder(value) ? value : { open: factory, pending: value }
  } catch (cause) {
    return { open: factory, pending: Promise.reject(cause) }
  }
}

// A leaf suspends once. Keep only the pending operation per delegation,
// including when two scopes are opening the same resource concurrently.
/**
 * Suspend a resource builder once while its owner opens a dependency.
 *
 * @param input - Pending acquisition, or absent to request the owner signal.
 *
 * @example
 * ```ts
 * const lease = resource(() => new DisposableStack())
 * const nested = resource(function* () { return yield* lease })
 * ```
 */
class LeafIterator<E, A, R> extends Suspension {
  readonly input: Open<E, R> | Leaf | Started | undefined
  constructor(input?: Open<E, R> | Leaf | Started) {
    super()
    this.input = input
  }

  [Symbol.iterator](): this {
    return this
  }

  next(value?: unknown): IteratorResult<this, A> {
    return this.pull(value, arguments.length === 0) as IteratorResult<this, A>
  }
}

/**
 * A lazy description of how to open a value and release it. Create one with
 * `resource` and delegate it in a resource builder or directly inside a scope.
 *
 * @typeParam E - Opening failures.
 * @typeParam A - Value delivered to the owner.
 * @typeParam R - Failures reported by typed releases.
 *
 * @example
 * ```ts
 * const lease = resource(() => new DisposableStack())
 * await scoped(async function* () {
 *   const stack = yield* lease
 * })
 * ```
 */
export class Resource<out E, out A, out R = never> {
  readonly #source: Build<E, A, R> | Open<E, R> | Leaf
  constructor(source: Build<E, A, R> | Open<E, R> | Leaf) {
    this.#source = source
  }

  /**
   * Reuse one acquisition within an owning scope, even for concurrent requests.
   * Keep the returned description and pass that same instance to each dependent.
   *
   * @example
   * ```ts
   * await scoped(async function* () {
   *   const common = resource(() => new DisposableStack()).shared()
   *   const pair = resource({ reader: common, writer: common })
   *   const { reader, writer } = yield* pair
   *   console.log(reader === writer) // true
   * })
   * ```
   */
  shared(): Resource<E, A, R> {
    return this.#source instanceof Shared
      ? this
      : new Resource<E, A, R>(new Shared(this))
  }

  /**
   * Delegate this description inside a synchronous resource builder. Each
   * delegation creates a fresh iterator.
   *
   * @example
   * ```ts
   * const lease = resource(() => new DisposableStack())
   * const nested = resource(function* () { return yield* lease })
   * ```
   */
  [Symbol.iterator](): Delegation &
    Iterator<ResourceStep<E, R> | Left<E>, A, unknown>
  [Symbol.iterator](): Iterator<Step<E, R> | ResourceStep<E, R>, A, unknown> {
    return typeof this.#source === 'function'
      ? compose(this.#source)
      : new LeafIterator<E, A, R>(this.#source)
  }

  /**
   * Open in the scope running this generator. Each delegation gets a
   * fresh request, including when multiple callers share a description.
   *
   * @example
   * ```ts
   * const lease = resource(() => new DisposableStack())
   * await scoped(async function* () {
   *   const stack = yield* lease
   *   return stack.disposed
   * })
   * ```
   */
  [Symbol.asyncIterator](): Delegation &
    AsyncIterator<Owned<ScopedError<E, R>>, A, unknown> {
    return new Acquisition(this) as unknown as AsyncIterator<
      Owned<ScopedError<E, R>>,
      A,
      unknown
    >
  }

  // Resolve a description only on first pull. Internal branches don't need
  // a public iterator, and a builder already owns its own suspension point.
  static begin(
    scope: Scope,
    description: Description,
    parent?: Pending,
  ): Leaf | Started | Promise<Result> {
    if (stopped(scope)) return Promise.resolve(stoppedResult(scope))
    const source = description.#source
    const input =
      typeof source === 'function' ? start(source, scope.signal) : source
    if ('next' in input)
      return Symbol.asyncIterator in input
        ? driveAsyncBuilder(scope, input, parent)
        : driveBuilder(scope, input, parent)
    if ('open' in input) return input
    return input.acquire(scope, parent)
  }

  // Parallel branches must publish failures immediately and still join
  // every late opening. Sequential guards can instead fail locally.
  static async open(
    scope: Scope,
    description: Description,
    parent?: Pending,
  ): Promise<Result> {
    try {
      // Internal parallel branches can read the cached step directly.
      const source = description.#source
      if (source instanceof Shared && !stopped(scope))
        return await source.join(scope, parent)
      const result = await Acquisition.open(scope, description, parent)
      if (!result.done) scope.fail(result.value)
      return result
    } catch (cause) {
      return failedAcquisition(scope, cause)
    }
  }
}

export function stoppedResult(
  scope: Scope,
): IteratorYieldResult<Left<unknown>> {
  return {
    done: false,
    value: scope.currentFailure() ?? left(aborted(scope.signal.reason)),
  }
}

export function stopped(scope: Scope): boolean {
  return scope.closing || scope.signal.aborted
}

function* compose<E, A, R>(
  build: Build<E, A, R>,
): Generator<Step<E, R>, A, unknown> {
  const signal = yield* new LeafIterator<E, ScopeSignal, R>()
  const iterator = start(build, signal)
  if (!('next' in iterator)) return yield* new LeafIterator<E, A, R>(iterator)
  if (Symbol.asyncIterator in iterator)
    return yield* new LeafIterator<E, A, R>(nestedBuilder<E, R>(iterator))
  let value = yield* iterator
  if (isEither(value)) value = yield* value
  const pending = pendingValue(value)
  return pending
    ? yield* new LeafIterator<E, A, R>(resolveBuilder(pending))
    : value
}

// Only crossing from a sync builder to an async one needs a handoff.
// Keep the closure out of ordinary synchronous delegation.
function nestedBuilder<E, R>(iterator: AsyncBuilder): Open<E, R> {
  return {
    acquire: (owner, parent) => driveAsyncBuilder(owner, iterator, parent),
  }
}

// A nested synchronous builder has no await of its own. Only a
// promised return needs another step in the owning driver.
function resolveBuilder(pending: Promise<unknown>): Open<never, never> {
  return {
    async acquire() {
      return { done: true, value: await pending }
    },
  }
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

/**
 * Coordinate concurrent requests for the same description within one owner.
 *
 * @param source - Description whose acquisition is shared.
 *
 * @example
 * ```ts
 * const lease = resource(() => new DisposableStack())
 * const common = lease.shared()
 * ```
 */
class Shared {
  readonly #source: Description
  constructor(source: Description) {
    this.#source = source
  }
  async acquire(
    scope: Scope,
    parent?: Pending,
  ): Promise<IteratorResult<Left<any>, unknown>> {
    // A caller can mutate its iterator result. Only the handle is shared.
    const result = await this.join(scope, parent)
    if (!result.done) return { done: false, value: result.value }
    if (stopped(scope)) return stoppedResult(scope)
    return { done: true, value: result.value }
  }

  join(
    scope: Scope,
    parent?: Pending,
  ): Promise<IteratorResult<Left<any>, unknown>> {
    const cache = (scope.resourceStack().shared ??= new Map<object, Pending>())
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

/**
 * Open a group under one owner and rebuild its tuple or named result.
 *
 * @param inputs - Group of resource descriptions.
 *
 * @example
 * ```ts
 * const lease = resource(() => new DisposableStack())
 * const pair = resource([lease, lease])
 * ```
 */
class Parallel {
  readonly #inputs: object
  constructor(inputs: object) {
    this.#inputs = inputs
  }
  async acquire(scope: Scope, parent?: Pending): Promise<Result> {
    const inputs = this.#inputs
    const keys = Array.isArray(inputs) ? undefined : inputKeys(inputs)
    // Read getters before launching any work, so a throwing getter cannot
    // leave an unjoined branch. Promise.all observes only settled results.
    const sources: Description[] = keys
      ? keys.map((k) => Reflect.get(inputs, k) as Description)
      : Array.from(inputs as Description[])
    const results = await Promise.all(
      sources.map((source) => Resource.open(scope, source, parent)),
    )
    const failure = scope.currentFailure()
    if (failure) return { done: false, value: failure }
    const values = results.map((result) => result.value)
    return { done: true, value: keys ? namedValues(keys, values) : values }
  }
}

type Member<T> = T extends readonly unknown[] ? T[number] : NamedMember<T>
export type OpenError<D> = D extends Resource<infer E, any, any> ? E : never
export type CloseError<D> = D extends Resource<any, any, infer R> ? R : never
export type ResourceValue<D> = D extends Resource<any, infer A, any> ? A : never

/**
 * Build a description from dependent resources and synchronous outcomes.
 * Delegate each dependency in order. The acquiring scope owns all releases.
 *
 * @param build - Generator returning the value to expose to the caller.
 *
 * @example
 * ```ts
 * const lease = resource(() => new DisposableStack())
 * const configured = resource(function* () {
 *   const stack = yield* lease
 *   stack.defer(() => console.log("finished"))
 *   return stack
 * })
 * ```
 */
export function resource<S extends ResourceStep<any, any> | Left<any>, A>(
  build: (signal: ScopeSignal) => Generator<S, A, unknown> & PlainReturn<A>,
): Resource<Errors<S>, Awaited<A>, Releases<S>>
/**
 * Build a resource with asynchronous steps owned by the acquiring scope.
 * A spawned child can still fail the owner after the builder returns.
 *
 * @param build - Async generator receiving the owner. Delegate acquisition and spawn here.
 *
 * @example
 * ```ts
 * const connection = resource(async function* () {
 *   const socket = yield* acquire(() => new DisposableStack())
 *   yield* spawn(() => right("ready"))
 *   return socket
 * })
 * ```
 */
export function resource<Eff extends ScopedStep, A>(
  build: (
    owner: ScopeSignal,
  ) => AsyncGenerator<Eff, A, unknown> & PlainReturn<A>,
): ScopedResource<DirectError<Eff>, A>
/**
 * Describe a native disposable. The owner calls its async or synchronous
 * disposal method when the scope closes.
 *
 * @param factory - Creates a disposable or returns a failed outcome on acquisition.
 *
 * @example
 * ```ts
 * const lease = resource(() => new DisposableStack())
 * ```
 */
export function resource<const T extends DisposableResult>(
  factory: (
    signal: ScopeSignal,
  ) => Exclude<T, Generator | AsyncGenerator> | PromiseLike<T>,
): Resource<AcquisitionError<T>, DelegatedValue<Awaited<T>>>
/**
 * Open independent dependencies concurrently under one owner. Success
 * preserves the input keys or tuple positions.
 *
 * @param inputs - Tuple or named group of descriptions.
 *
 * @example
 * ```ts
 * const lease = resource(() => new DisposableStack())
 * const pair = resource({ input: lease, output: lease })
 * ```
 */
export function resource<
  const T extends object & { [K in keyof T]: Description },
>(
  inputs: NamedInputs<T>,
): Resource<
  OpenError<Member<T>>,
  { -readonly [K in keyof T]: ResourceValue<T[K]> },
  CloseError<Member<T>>
>
/**
 * Pair an opener with cleanup. Opening is deferred until acquisition.
 * Use the options overload if cleanup can return a typed failure.
 *
 * @param open - Creates a value or returns an outcome, optionally asynchronously.
 * @param close - Releases the original successful payload once.
 *
 * @example
 * ```ts
 * const controller = resource(() => new AbortController(), c => c.abort())
 * ```
 */
export function resource<const T>(
  open: (signal: ScopeSignal) => T,
  close: (value: AcquiredValue<T>) => void | PromiseLike<void>,
): Resource<AcquisitionError<T>, DelegatedValue<Awaited<T>>>
/**
 * Keep typed release failures visible through composition. A failed release
 * can fail an otherwise successful scope or accompany an earlier failure.
 *
 * @param open - Creates the resource or returns a failed outcome.
 * @param options - Supply a `release` callback returning an outcome.
 *
 * @example
 * ```ts
 * const lock = resource(() => "lease", { release: () => left("Lost") })
 * ```
 */
export function resource<
  const T,
  const R extends Either<unknown, void> | PromiseLike<Either<unknown, void>>,
>(
  open: (signal: ScopeSignal) => T,
  options: { readonly release: (value: AcquiredValue<T>) => R },
): Resource<
  AcquisitionError<T>,
  DelegatedValue<Awaited<T>>,
  AcquisitionError<R>
>
export function resource(
  open: ((signal: ScopeSignal) => unknown) | object,
  close?: ResourceRelease,
): Resource<unknown, unknown, unknown> {
  if (typeof open !== 'function')
    return new Resource<unknown, unknown, unknown>(new Parallel(open))
  return new Resource(
    close === undefined
      ? (open as Build<unknown, unknown, unknown>)
      : { open: open as (signal: ScopeSignal) => unknown, close },
  )
}
