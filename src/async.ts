import type { Selected, SelectSource } from './select.ts'

import {
  type Either,
  type InferA,
  type InferE,
  Left,
  Right,
  left,
  right,
} from './either.ts'

/**
 * A thrown value or rejected promise captured by yeet.
 *
 * `cause` is the original value. Narrow it before reading properties such
 * as `message`, since JavaScript allows throwing any value.
 */
export type Rejected<out Cause = unknown> = {
  readonly _tag: 'Rejected'

  /** The original thrown value or rejection reason. */
  readonly cause: Cause
}

/**
 * Build the error payload for a captured exception.
 *
 * Use `left(rejected(cause))` to return a failed outcome from a task.
 */
export const rejected = <const Cause>(cause: Cause): Rejected<Cause> => ({
  _tag: 'Rejected',
  cause,
})

/** Wrap a thrown value in the failure branch used by the runners. */
export const toRejectedLeft = (cause: unknown): Left<Rejected> =>
  left(rejected(cause))

/** Call the error factory and wrap its result in `Left`. If the factory
 * itself throws, return `Left<Rejected>` with the original cause. */
export function failureFrom<E, Args extends unknown[]>(
  factory: (...args: Args) => E,
  ...args: Args
): Left<E | Rejected> {
  try {
    return left(factory(...args))
  } catch (cause) {
    return toRejectedLeft(cause)
  }
}

/**
 * A primary failure accompanied by failures from teardown.
 *
 * Inspect `error` to decide why the operation stopped. Report each entry
 * in `suppressed` to account for failures while closing resources or
 * joining children. The order can differ from wall-clock order.
 */
export type Suppressed<out Error = unknown, out SuppressedError = unknown> = {
  readonly _tag: 'Suppressed'

  /** The primary failure that stopped the operation. */
  readonly error: Error

  /** Secondary failures in the order reported by the scope. */
  readonly suppressed: readonly SuppressedError[]
}

/**
 * Attach secondary failures to a primary error in the supplied order.
 *
 * @param error - The failure that determined the outcome.
 * @param suppressed - The additional failures to report alongside it.
 */
export const suppressed = <const Error, const SuppressedError>(
  error: Error,
  suppressed: readonly SuppressedError[],
): Suppressed<Error, SuppressedError> => ({
  _tag: 'Suppressed',
  error,
  suppressed,
})

/**
 * Cancellation reason sent to unfinished siblings when a task wins
 * `forkFirst` or `forkRace` with a `Right`.
 */
export type SiblingSettled = {
  readonly _tag: 'SiblingSettled'
}

const SIBLING_SETTLED: SiblingSettled = { _tag: 'SiblingSettled' }

/**
 * Return the shared reason for cancellation by a successful sibling.
 *
 * A losing task can check `signal.reason === siblingSettled()`.
 */
export const siblingSettled = (): SiblingSettled => SIBLING_SETTLED

/**
 * Cancellation reason sent to unfinished workers when their consumer
 * closes the `forkEach` iterator early, for example with `break`.
 */
export type ForkEachStopped = {
  readonly _tag: 'ForkEachStopped'
}

const FORK_EACH_STOPPED: ForkEachStopped = { _tag: 'ForkEachStopped' }

/**
 * Return the shared reason for early termination of a `forkEach` loop.
 *
 * A worker can check `signal.reason === forkEachStopped()`.
 */
export const forkEachStopped = (): ForkEachStopped => FORK_EACH_STOPPED

/**
 * An operation stopped by cancellation.
 *
 * `reason` carries the abort signal's original reason. A parent can supply
 * any value, so the default reason type is `unknown`.
 */
export type Aborted<out Reason = unknown> = {
  readonly _tag: 'Aborted'

  /** The reason supplied by the aborting signal. */
  readonly reason: Reason
}

/**
 * Build a cancellation payload from a reason such as `signal.reason`.
 * This helper leaves the signal unchanged.
 */
export const aborted = <const Reason>(reason: Reason): Aborted<Reason> => ({
  _tag: 'Aborted',
  reason,
})

/**
 * All failures a scope can report, including failures during cleanup.
 *
 * A domain error appears directly in the union. An uncaught defect becomes
 * {@link Rejected} and cancellation becomes {@link Aborted}. If teardown
 * also fails, {@link Suppressed} retains the primary failure in `error`.
 *
 * @typeParam E - Domain failures returned or propagated by the operation.
 * @typeParam Reason - The value supplied when cancelling the operation.
 * @typeParam Cause - The value captured from a throw or rejection.
 */
export type ExitError<E = never, Reason = unknown, Cause = unknown> =
  | E
  | Aborted<Reason>
  | Rejected<Cause>
  | Suppressed<
      | E
      | Aborted<Reason>
      | Rejected<Cause>
      | Suppressed<unknown, Rejected<Cause>>,
      Rejected<Cause>
    >

/**
 * The settled result of a scope or child task.
 *
 * A `Right` holds the success value. A `Left` holds an {@link ExitError}.
 * Even `Exit<never, A>` can report cancellation, rejection or cleanup failure.
 *
 * @typeParam E - Domain failures.
 * @typeParam A - Success value.
 * @typeParam Reason - Cancellation reason.
 * @typeParam Cause - Captured exception or rejection.
 */
export type Exit<
  E = never,
  A = void,
  Reason = unknown,
  Cause = unknown,
> = Either<ExitError<E, Reason, Cause>, A>

/**
 * Start a thunk immediately and await its result. A synchronous throw
 * or promise rejection becomes `Left<Rejected>`.
 *
 * Pass a thunk when starting the operation itself can throw.
 * Use `yield* await raise(() => read())` to propagate a failure.
 */
function raiseImpl<T>(
  fn: () => T | PromiseLike<T>,
): Promise<Either<Rejected, Awaited<T>>>

/**
 * Observe an existing promise. Fulfillment becomes `Right` and rejection
 * becomes `Left<Rejected>`. To capture errors during promise creation,
 * pass a thunk instead.
 */
function raiseImpl<T>(p: PromiseLike<T>): Promise<Either<Rejected, T>>

/**
 * Wrap a domain error in `Left` for an early return.
 *
 * @example
 * ```ts
 * if (!user) return raise({ _tag: 'MissingUser', id })
 * ```
 */
function raiseImpl<const E>(e: E): Left<E>
function raiseImpl(x: unknown): Promise<Either<Rejected, unknown>> | Left<any> {
  if (typeof x === 'function') {
    return Promise.try(x as () => unknown).then(right, toRejectedLeft)
  }

  if (typeof x === 'object' && x !== null) {
    let then: unknown
    try {
      then = (x as { readonly then?: unknown }).then
    } catch {
      return Promise.resolve(x).then(right, toRejectedLeft)
    }

    if (typeof then === 'function') {
      return Promise.resolve(x).then(right, toRejectedLeft)
    }
  }

  return left(x)
}

/**
 * The result of capturing work that can throw. Existing `Either` values
 * keep their branches and raw success values become `Right`.
 */
type Captured<T> = [T] extends [never]
  ? Either<Rejected, never>
  : T extends Either<any, any>
    ? Either<InferE<T> | Rejected, InferA<T>>
    : Either<Rejected, T>

/**
 * Inspect a result locally before deciding whether to propagate it.
 * A thrown value or rejected promise becomes `Left<Rejected>`.
 */
type Capture = {
  /** Return the existing outcome by identity. */
  <E, A>(value: Either<E, A>): Either<E, A>

  /**
   * Call the thunk now. A synchronous result stays synchronous.
   * If it returns a promise, await the captured outcome. An eventual
   * `Either` keeps its original branch.
   */
  <T>(
    work: () => T,
  ): [T] extends [never]
    ? Captured<never>
    : T extends PromiseLike<infer A>
      ? Promise<Captured<Awaited<A>>>
      : Captured<T>

  /** Await the promise and preserve an existing `Either` on fulfillment. */
  <T>(promise: PromiseLike<T>): Promise<Captured<Awaited<T>>>

  /** Wrap a plain value in `Right`. */
  <const A>(value: A): Right<A>
}

// oxlint-disable-next-line typescript/promise-function-async
const capture: Capture = ((input: unknown) => {
  let value: unknown
  try {
    value = typeof input === 'function' ? (input as () => unknown)() : input
    if (value instanceof Left || value instanceof Right) return value

    if (
      value !== null &&
      (typeof value === 'object' || typeof value === 'function') &&
      typeof (value as { readonly then?: unknown }).then === 'function'
    ) {
      return Promise.resolve(value).then(finishCaptured, toRejectedLeft)
    }

    return right(value)
  } catch (cause) {
    return toRejectedLeft(cause)
  }
}) as Capture

function finishCaptured(value: unknown): Either<unknown, unknown> {
  return value instanceof Left || value instanceof Right ? value : right(value)
}

/**
 * Return a domain failure or capture work that may throw or reject.
 *
 * Use `return raise(error)` for a domain error. Functions and promises
 * select the work overloads, so use `left` to return either as an error
 * payload. A successful operation returns its value inside `Right`, even
 * when that value is itself an `Either`.
 *
 * Use `raise.capture` to inspect an existing or eventual `Either` directly.
 *
 * @example
 * ```ts
 * const result = await either(async function* (raise) {
 *   const cached = await raise.capture(() => cache.read(id))
 *   if (cached._tag === 'Right') return cached.value
 *   return yield* await raise(() => fetchUser(id))
 * })
 * ```
 */
export const raise: Raise = /* @__PURE__ */ Object.assign(raiseImpl, {
  capture,
  raise: raiseImpl,
}) as Raise

/**
 * The callable helper supplied to `either` and exposed on {@link ScopeContext}.
 */
export type Raise = typeof raiseImpl & {
  /**
   * Inspect work locally. An existing `Either` passes through unchanged.
   * A thunk can return an outcome, a plain value or a promise of either.
   * Throws and rejections become `Left<Rejected>`.
   */
  readonly capture: Capture

  /** The same callable, available for destructuring as `{ raise }`. */
  readonly raise: Raise
}

/**
 * Work run in a child scope. Return an `Either` directly or in a promise.
 * The parent waits for the child's cleanup before releasing its resources.
 *
 * @param signal - The child's own signal. Pass it to pending I/O so that
 * cancellation can interrupt the work.
 */
export type ScopeTask<out E, out A> = (
  signal: ScopeSignal,
) => Either<E, A> | PromiseLike<Either<E, A>>

/**
 * A handle returned by `yield* signal.spawn(task)`. Failure propagates
 * to the owning scope even when nobody calls `join`.
 */
export type SpawnedTask<out E, out A> = {
  /**
   * Wait for the child's outcome, including cleanup. Repeated calls
   * observe the same promise and never restart the child.
   */
  readonly join: () => Promise<Exit<E, A>>
}

/** Limits for a single {@link ScopeSignal.forkEach} iterator. */
export type ForkEachOptions = {
  /**
   * Maximum number of active workers and buffered completions combined.
   * Must be a positive safe integer. An invalid limit fails the owning
   * scope with `Rejected`.
   */
  readonly concurrency: number
}

/**
 * Process one item in a child scope. Return the outcome to the consumer.
 *
 * @param item - The input pulled from the source.
 * @param signal - The worker's signal, cancelled when the loop closes early.
 * @param index - Zero-based input position, independent of completion order.
 */
export type ForkEachTask<in Input, out E, out A> = (
  item: Input,
  signal: ScopeSignal,
  index: number,
) => Either<E, A> | PromiseLike<Either<E, A>>

/** One worker outcome paired with the input that produced it. */
export type ForkEachCompletion<out Input, out E, out A> = {
  /** The original input given to the worker. */
  readonly item: Input

  /** Zero-based position in the source. */
  readonly index: number

  /** The worker outcome after its scope has closed. */
  readonly result: Exit<E, A>
}

/**
 * A single-use stream of worker completions in settlement order.
 *
 * The first pull starts the workers. Leaving a `for await` loop early or
 * disposing the iterator cancels unfinished work and waits for teardown.
 * Use `await using` when pulling manually.
 */
export type ForkEachIterator<Input, E, A> = AsyncIterableIterator<
  ForkEachCompletion<Input, E, A>
> &
  AsyncDisposable

type AwaitedScopeTask<T> = T extends (signal: ScopeSignal) => infer R
  ? Awaited<R>
  : never

/**
 * Extract the error returned by a task, before the runner adds scope failures.
 */
export type ScopeTaskError<T> = InferE<AwaitedScopeTask<T>>

/** Extract the success value returned by a task, unwrapping its promise. */
export type ScopeTaskValue<T> = InferA<AwaitedScopeTask<T>>

/** Success values from `forkAll`, aligned with the input task tuple. */
export type ScopeTaskValues<T extends readonly ScopeTask<any, any>[]> = {
  -readonly [K in keyof T]: ScopeTaskValue<T[K]>
}

/**
 * Failures from an unsuccessful `forkFirst`, aligned with the input
 * task tuple. Each position includes the corresponding scope failures.
 */
export type ScopeTaskErrors<T extends readonly ScopeTask<any, any>[]> = {
  -readonly [K in keyof T]: ExitError<ScopeTaskError<T[K]>>
}

type AcquiredValue<T> =
  Awaited<T> extends infer Result
    ? Result extends Either<any, any>
      ? InferA<Result>
      : Result
    : never

type AcquisitionError<T> =
  Awaited<T> extends infer Result
    ? Result extends Either<any, any>
      ? InferE<Result>
      : never
    : never

type AcquisitionEffect<T> = AsyncIterableIterator<
  Left<ExitError<AcquisitionError<T>>>,
  AcquiredValue<T>,
  unknown
>

type ResourceRelease<T> = (
  resource: AcquiredValue<T>,
) => void | PromiseLike<void>

type AcquisitionRelease<T> = [AcquiredValue<T>] extends [
  Disposable | AsyncDisposable,
]
  ? [release?: ResourceRelease<T>]
  : [release: ResourceRelease<T>]

/**
 * An `AbortSignal` that also owns child tasks, readers and resources.
 *
 * Pass the signal to cancellable I/O. Closing the scope cancels unfinished
 * work, joins it and then releases acquired resources in reverse order.
 * A pending operation that ignores cancellation can delay scope exit.
 */
export type ScopeSignal = AbortSignal & {
  /**
   * Share one async source among named consumers. Each active consumer
   * receives the same items in source order. A consumer can return early
   * while the others keep reading.
   *
   * `maxLag` bounds unread items per consumer. An item already being
   * processed no longer occupies a slot. A failure stops the other
   * consumers. Success returns their results keyed by name.
   */
  readonly broadcast: import('./broadcast.ts').Broadcast

  /**
   * Open a disposable resource on `yield*`. The scope calls its async
   * or synchronous disposer after child work has finished.
   *
   * @param factory - Receives the scope signal and may return a resource,
   * an `Either` or a promise of either.
   */
  acquire<
    const T extends
      | Disposable
      | AsyncDisposable
      | Either<unknown, Disposable | AsyncDisposable>,
  >(
    factory: (signal: ScopeSignal) => T | PromiseLike<T>,
  ): AcquisitionEffect<T>

  /**
   * Open a resource on `yield*` and register its release before returning
   * it to the caller. A failed factory short-circuits the scope. A resource
   * that arrives after cancellation is released without reaching the caller.
   *
   * @param factory - Opens the resource using the scope signal.
   * @param release - Called with the unwrapped resource. Required for
   * resources without a disposal method. The scope awaits async release.
   *
   * @example
   * ```ts
   * const db = yield* signal.acquire(
   *   child => connect(child),
   *   connection => connection.close(),
   * )
   * ```
   */
  acquire<const T>(
    factory: (signal: ScopeSignal) => T,
    ...release: AcquisitionRelease<T>
  ): AcquisitionEffect<T>

  /**
   * Start a child on `yield*`. Its failure stops the owning scope even
   * if the caller never joins the handle. Use this for work the parent
   * depends on throughout its lifetime, such as a lease renewal.
   *
   * @example
   * ```ts
   * yield* signal.spawn(renewLease)
   * const receipt = yield* await writeBatch(signal)
   * return receipt
   * ```
   */
  spawn<T extends ScopeTask<unknown, unknown>>(
    task: T,
  ): AsyncIterableIterator<
    Left<ScopeTaskError<T>> | Left<Aborted>,
    SpawnedTask<ScopeTaskError<T>, ScopeTaskValue<T>>,
    unknown
  >

  /**
   * Start a child immediately and return its outcome after cleanup.
   * Inspect the result locally or use `yield* await` to propagate it.
   * This overload infers no domain error for a task returning only `Right`.
   */
  fork<A>(
    task: (signal: ScopeSignal) => Right<A> | PromiseLike<Right<A>>,
  ): Promise<Exit<never, A>>

  /**
   * Start a child immediately. A task returning only `Left` has no
   * success value. Its domain failure stays local until propagated.
   */
  fork<E>(
    task: (signal: ScopeSignal) => Left<E> | PromiseLike<Left<E>>,
  ): Promise<Exit<E, never>>

  /**
   * Start a child immediately. Await the outcome to inspect it locally,
   * or delegate with `yield* await` to propagate failure. Use `spawn`
   * when a child failure must interrupt the parent without a join.
   */
  fork<E, A>(task: ScopeTask<E, A>): Promise<Exit<E, A>>

  /**
   * Start all tasks together and return their values in input order.
   * The first failure cancels unfinished siblings and waits for their
   * cleanup. An empty input succeeds with an empty tuple.
   */
  forkAll<const T extends readonly ScopeTask<any, any>[]>(
    tasks: T,
  ): Promise<Exit<ScopeTaskError<T[number]>, ScopeTaskValues<T>>>

  /**
   * Take the first success and cancel the remaining tasks. If every
   * task fails, return all failures in input order. An empty input
   * fails with an empty tuple. Cleanup failures can override a win.
   */
  forkFirst<const T extends readonly ScopeTask<any, any>[]>(
    tasks: T,
  ): Promise<Exit<ScopeTaskErrors<T>, ScopeTaskValue<T[number]>>>

  /**
   * Take the first outcome, success or failure. Cancel and join
   * unfinished siblings before returning. Cleanup failures can override
   * a success or accompany a failure. Empty input yields `Rejected`.
   */
  forkRace<const T extends readonly ScopeTask<any, any>[]>(
    tasks: T,
  ): Promise<Exit<ScopeTaskError<T[number]>, ScopeTaskValue<T[number]>>>

  /**
   * Read named sources fairly as `[name, item]` pairs. Each source
   * has at most one pending read or ready item. A yielded `Left` is
   * data for the caller. A thrown read fails the scope.
   *
   * Leaving the loop cancels pending reads and joins the readers.
   */
  select<const S extends { [K in keyof S]: SelectSource }>(
    sources: S,
  ): AsyncIterableIterator<Selected<S>, void> & AsyncDisposable

  /**
   * Process a lazy input with bounded concurrency. Each completion
   * contains the original item, its input index and the worker's exit.
   * The caller decides which failures should stop the loop.
   *
   * Breaking early cancels outstanding workers and closes the source.
   * A source failure stops the scope.
   *
   * @example
   * ```ts
   * for await (const { result } of signal.forkEach(rows, { concurrency: 4 }, save)) {
   *   receipts.push(yield* result)
   * }
   * ```
   */
  forkEach<Input, E, A>(
    items: Iterable<Input> | AsyncIterable<Input>,
    options: ForkEachOptions,
    task: ForkEachTask<Input, E, A>,
  ): ForkEachIterator<Input, E, A>
}

/**
 * The argument passed to the generator in `scoped`, `deadline` and `retry`.
 */
export type ScopeContext = {
  /** Return a domain failure or capture a fallible operation. */
  readonly raise: Raise

  /** Own resources and children and pass cancellation through to I/O. */
  readonly signal: ScopeSignal
}
