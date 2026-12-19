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
import { transfer, withSuppressed } from './scope-cleanup.ts'
import {
  type Leaf,
  invoke,
  failedAcquisition,
  settleAcquisition,
  snapshotRelease,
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
  ): Promise<IteratorResult<Left<ExitError<E, unknown, unknown, R>>, unknown>>
}

// A nested description delegates synchronously to its parent. Ask the
// root driver for its signal before invoking a one-argument factory.
const ownerSignal: unique symbol = Symbol('ownerSignal')
type Step<E, R> = Open<E, R> | Left<E> | typeof ownerSignal | Started | Leaf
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
class LeafIterator<E, A, R> implements Iterator<Open<E, R> | Leaf, A, unknown> {
  #pending: Open<E, R> | Leaf | undefined
  constructor(open: Open<E, R> | Leaf) {
    this.#pending = open
  }
  next(value?: unknown): IteratorResult<Open<E, R> | Leaf, A> {
    const open = this.#pending
    if (!open) return { done: true, value: value as A }
    this.#pending = undefined
    return { done: false, value: open }
  }
}

/** A lazy description. Each delegation creates a fresh iterator. */
export class Resource<out E, out A, out R = never> {
  readonly #source: Build<E, A, R> | Open<E, R> | Leaf
  constructor(source: Build<E, A, R> | Open<E, R> | Leaf) {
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

  // Called on first next(), never at description construction. A disposable
  // can finish in the caller's existing acquisition cursor.
  static begin(
    scope: Scope,
    description: Description,
    parent?: Pending,
  ): Started | Leaf | Promise<Result> {
    if (stopped(scope)) return Promise.resolve(stoppedResult(scope))
    const source = description.#source
    if (typeof source !== 'function')
      return 'open' in source ? source : source.acquire(scope, parent)
    const iterator = start(source, scope.signal)
    return 'next' in iterator ? drive(scope, iterator, parent) : iterator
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
      const opening = Resource.begin(scope, description, parent)
      const result = await ('pending' in opening || 'open' in opening
        ? finishOpening(scope, opening)
        : opening)
      if (!result.done) scope.fail(result.value)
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

function stoppedResult(scope: Scope): IteratorYieldResult<Left<unknown>> {
  return {
    done: false,
    value: scope.currentFailure() ?? left(aborted(scope.signal.reason)),
  }
}

// Consume the leaf's single IteratorResult directly. An async generator
// wrapper here would allocate a second yield* protocol for every leaf.
async function drive(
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
      let result: Result
      if ('open' in input || 'factory' in input) {
        const started = 'factory' in input
        const release = started ? undefined : snapshotRelease(input.close)
        if (!started && stopped(scope)) {
          return closeBuilder(iterator, stoppedResult(scope).value)
        }
        if (!scope.beginAcquisition()) {
          return closeBuilder(iterator, stoppedResult(scope).value)
        }
        const trace = scope.trace?.task(
          'acquire',
          started ? input.factory : input.open,
        )
        try {
          const opened = await invoke(
            started ? input : input.open,
            scope.signal,
          )
          result = settleAcquisition(scope, opened, release, trace)
        } catch (cause) {
          result = failedAcquisition(scope, cause, trace)
        } finally {
          if (trace && !trace.ended) trace.reject()
          scope.endAcquisition()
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
    return { done: true, value: await value }
  } catch (cause) {
    return closeBuilder(iterator, toRejectedLeft(cause))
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

  // oxlint-disable-next-line typescript/promise-function-async -- reuse the pending result.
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
      // oxlint-disable-next-line typescript/promise-function-async -- open already observes rejection.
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
      : { open: open as (signal: ScopeSignal) => unknown, close },
  )
}
