import type {
  Delegation,
  ItemSource,
  TaskReturn,
  PlainReturn,
} from './iteration.ts'
import type { NamedInputs, NamedMember } from './named-inputs.ts'
import type {
  Resource,
  OpenError,
  CloseError,
  ResourceValue,
} from './resource.ts'
import type { Selected, SelectSource } from './select.ts'

import {
  type Either,
  type InferA,
  type InferE,
  type Left,
  type Right,
  isEither,
  left,
  right,
} from './either.ts'
import {
  delegable,
  nativePromise,
  type OutcomePromise,
} from './outcome-promise.ts'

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
 * Its secondary entries can be returned domain errors or rejected defects.
 *
 * @typeParam E - Domain failures returned or propagated by the operation.
 * @typeParam Reason - The value supplied when cancelling the operation.
 * @typeParam Cause - The value captured from a throw or rejection.
 * @typeParam Release - Additional errors returned by typed release callbacks.
 */
export type ExitError<
  E = never,
  Reason = unknown,
  Cause = unknown,
  Release = never,
> =
  | E
  | Release
  | Aborted<Reason>
  | Rejected<Cause>
  | Suppressed<
      | E
      | Release
      | Aborted<Reason>
      | Rejected<Cause>
      | Suppressed<unknown, Release | Rejected<Cause>>,
      Release | Rejected<Cause>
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
 * @typeParam Release - Additional errors returned by typed release callbacks.
 */
export type Exit<
  E = never,
  A = void,
  Reason = unknown,
  Cause = unknown,
  Release = never,
> = Either<ExitError<E, Reason, Cause, Release>, A>

/** Inspect a synchronous return without awaiting promises held as data. */
export type DirectError<T> = T extends Left<infer E> ? E : never

/** Unwrap one outcome layer, leaving ordinary values alone. */
export type OutcomeValue<T> =
  T extends Left<any> ? never : T extends Right<infer A> ? A : T

/**
 * Inspect a result locally before deciding whether to propagate it.
 * A thrown value or rejected promise becomes `Left<Rejected>`.
 */
type Captured<T, E> = Either<InferE<T> | E | Rejected, OutcomeValue<T>>
type CapturedWork<T, E> = [Extract<T, PromiseLike<unknown>>] extends [never]
  ? Captured<T, E>
  : // A promise-returning function can throw before producing its promise.
    | Left<E | Rejected>
    | (T extends PromiseLike<unknown>
        ? OutcomePromise<Captured<Awaited<T>, E>>
        : Captured<T, E>)

type Capture = {
  /** Keep an existing outcome and its exact branch by identity. */
  <T extends Either<unknown, unknown>>(value: T): T
  /** Start once now. A synchronous startup failure is a Left. */
  <T, const E = never>(
    work: () => T,
    onReject?: (cause: unknown) => E,
  ): CapturedWork<T, E>
  /** Observe a pending operation. Only defects reach the optional mapper. */
  <T, const E = never>(
    promise: PromiseLike<T>,
    onReject?: (cause: unknown) => E,
  ): OutcomePromise<Captured<Awaited<T>, E>>
}

/**
 * Inspect work immediately without short-circuiting the caller.
 * A thunk runs once. Its plain return value becomes Right. Existing outcomes
 * pass through unchanged. Only throws and rejections reach onReject.
 * Without a mapper, or if it throws, the failure is Rejected.
 * Await a promise input or an asynchronous thunk.
 *
 * @example
 * ```ts
 * const cached = await capture(() => cache.read(id))
 * if (cached._tag === 'Right') return cached.value
 * ```
 */
// oxlint-disable-next-line typescript/promise-function-async
export const capture: Capture = ((
  input: unknown,
  onReject?: (cause: unknown) => unknown,
) => {
  let value: unknown
  try {
    value = typeof input === 'function' ? (input as () => unknown)() : input
    if (isEither(value)) return value

    if (
      value !== null &&
      (typeof value === 'object' || typeof value === 'function')
    ) {
      const then = (value as { readonly then?: unknown }).then
      if (typeof then === 'function') {
        const fail = onReject ? rejectionHandler(onReject) : toRejectedLeft
        if (then === Promise.prototype.then && nativePromise(value))
          return delegable(value.then(finishCaptured, fail))
        // Assimilate a foreign thenable once, preserving its receiver and
        // the microtask boundary even when its getter is stateful.
        const { promise, resolve, reject } = Promise.withResolvers<unknown>()
        queueMicrotask(() => {
          try {
            Reflect.apply(then, value, [resolve, reject])
          } catch (cause) {
            reject(cause)
          }
        })
        return delegable(promise.then(finishCaptured, fail))
      }
    }

    return right(value)
  } catch (cause) {
    const failure = onReject
      ? failureFrom(onReject, cause)
      : toRejectedLeft(cause)
    // A foreign promise can throw while reading its then getter.
    return typeof input === 'function'
      ? failure
      : delegable(Promise.resolve(failure))
  }
}) as Capture

function rejectionHandler(map: (cause: unknown) => unknown) {
  return (cause: unknown) => failureFrom(map, cause)
}

function finishCaptured(value: unknown): Either<unknown, unknown> {
  return isEither(value) ? value : right(value)
}

type TaskBody<E, A, Release> =
  | Either<E, A>
  | (AsyncGenerator<
      Either<ExitError<E, unknown, unknown, Release>, unknown>,
      A,
      unknown
    > &
      PlainReturn<A>)

type TaskResult<E, A, Release = never> =
  | TaskBody<E, A, Release>
  | PromiseLike<TaskBody<E, A, Release>>

/**
 * Work run in a child scope. Return an `Either` directly or in a promise,
 * or delegate steps in an async generator using the child's own signal.
 * The parent waits for the child's cleanup before releasing its resources.
 *
 * @param signal - The child's own signal. Pass it to pending I/O so that
 * cancellation can interrupt the work.
 */
export type ScopeTask<out E, out A, out Release = never> = (
  signal: ScopeSignal,
) => TaskResult<E, A, Release>

/**
 * A handle returned by `yield* signal.spawn(task)`. Failure propagates
 * to the owning scope even when nobody calls `join`.
 */
export type SpawnedTask<out E, out A, out Release = never> = {
  /**
   * Wait for the child's outcome, including cleanup. Repeated calls
   * observe the same promise and never restart the child.
   */
  readonly join: () => OutcomePromise<Exit<E, A, unknown, unknown, Release>>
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
 * Process one item in a child scope. Return an outcome or use an async
 * generator to delegate steps. Resources belong to this item and close
 * before the consumer receives its completion.
 *
 * @param item - The input pulled from the source.
 * @param signal - The worker's signal, cancelled when the loop closes early.
 * @param index - Zero-based input position, independent of completion order.
 */
export type ForkEachTask<in Input, out E, out A, out Release = never> = (
  item: Input,
  signal: ScopeSignal,
  index: number,
) => TaskResult<E, A, Release>

/** One worker outcome paired with the input that produced it. */
export type ForkEachCompletion<out Input, out E, out A, out Release = never> = {
  /** The original input given to the worker. */
  readonly item: Input

  /** Zero-based position in the source. */
  readonly index: number

  /** The worker outcome after its scope has closed. */
  readonly result: Exit<E, A, unknown, unknown, Release>
}

/**
 * A single-use stream of worker completions in settlement order.
 *
 * The first pull starts the workers. Leaving a `for await` loop early or
 * disposing the iterator cancels unfinished work and waits for teardown.
 * Use `await using` when pulling manually.
 */
export type ForkEachIterator<
  Input,
  E,
  A,
  Release = never,
> = AsyncIterableIterator<ForkEachCompletion<Input, E, A, Release>> &
  AsyncDisposable

// A joined child can already carry Suppressed<Domain | …>. Recover the
// primary and release tags before Exit adds the outer cleanup envelope.
type ScopeDomainError<E> = E extends Aborted | Rejected
  ? never
  : E extends Suppressed<infer Primary, infer Secondary>
    ? Exclude<
        Primary | Secondary,
        Aborted | Rejected | Suppressed<unknown, unknown>
      >
    : E

// A returned release error may also be the primary failure. Only the
// secondary slot records which errors can occur during cleanup.
type ReleaseError<E> =
  E extends Suppressed<unknown, infer S> ? Exclude<S, Rejected> : never
export type ScopedExit<E, A> = Exit<
  ScopeDomainError<E>,
  A,
  unknown,
  unknown,
  ReleaseError<E>
>

// A synchronous Left already establishes the error and has no success
// value. Avoid instantiating the async task machinery for each such tag.
export type TaskErrors<T> =
  T extends Left<infer E> ? E : SettledTaskErrors<Awaited<T>>
type SettledTaskErrors<R> =
  R extends AsyncGenerator<infer Eff, unknown, unknown>
    ? DirectError<Eff>
    : DirectError<R>
type TaskError<R> = ScopeDomainError<TaskErrors<R>>
type TaskRelease<R> = ReleaseError<TaskErrors<R>>

export type TaskValue<T> =
  T extends Left<unknown> ? never : SettledTaskValue<Awaited<T>>
type SettledTaskValue<R> =
  R extends AsyncGenerator<unknown, infer Ret, unknown>
    ? Ret
    : R extends Right<infer A>
      ? A
      : never

// Groups infer a tuple of callbacks. Reuse the same outcome inference as
// fork, spawn and forkEach for each callback's return type.
type ScopeTaskError<T extends ScopeTask<any, unknown, any>> = TaskErrors<
  ReturnType<T>
>
type ScopeTaskValue<T extends ScopeTask<any, unknown, any>> = TaskValue<
  ReturnType<T>
>

// A mapped tuple through a filtered generic is only known to be an array
// once its task group has been inferred.
type FailedGroup<T> = T extends readonly unknown[] ? AllFailed<T> : never
/** Every candidate failed. The errors follow input order. */
export type AllFailed<Errors extends readonly unknown[]> = {
  readonly _tag: 'AllFailed'
  readonly errors: Errors
}

type Tasks = readonly ScopeTask<any, unknown, any>[]
type Group<T> = object & { [K in keyof T]: ScopeTask<any, unknown, any> }
type Member<T> = T extends readonly unknown[] ? T[number] : NamedMember<T>
type CheckedGroup<T extends Group<T>> = TaskReturn<ReturnType<Member<T>>>
type ScopeTaskValues<T extends Group<T>> = {
  -readonly [K in keyof T]: ScopeTaskValue<NonNullable<T[K]>>
}

/**
 * Failures from an unsuccessful `forkFirst`, aligned with the input
 * task tuple. Each position includes the corresponding scope failures.
 */
type ScopeTaskErrors<T extends readonly ScopeTask<any, unknown, any>[]> = {
  -readonly [K in keyof T]: ExitError<
    TaskError<ReturnType<T[K]>>,
    unknown,
    unknown,
    TaskRelease<ReturnType<T[K]>>
  >
}

export type AcquiredValue<T> =
  Awaited<T> extends infer Result
    ? Result extends Either<any, any>
      ? InferA<Result>
      : Result
    : never

export type AcquisitionError<T> =
  Awaited<T> extends infer Result
    ? Result extends Either<any, any>
      ? InferE<Result>
      : never
    : never

export type DisposableResult =
  | Disposable
  | AsyncDisposable
  | Either<unknown, Disposable | AsyncDisposable>
type AcquisitionEffect<T, R = void> = Delegation &
  AsyncIterableIterator<
    Left<ExitError<AcquisitionError<T>, unknown, unknown, AcquisitionError<R>>>,
    AcquiredValue<T>,
    unknown
  >

type ReleaseResult = Either<unknown, void>

/**
 * An `AbortSignal` that also owns child tasks, readers and resources.
 *
 * Pass the signal to cancellable I/O. Closing the scope cancels unfinished
 * work, joins it and then releases acquired resources in reverse order.
 * A pending operation that ignores cancellation can delay scope exit.
 */
export interface ScopeSignal extends AbortSignal {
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

  /** Delegate a reusable resource description to this scope. */
  acquire<E, A, R>(
    description: Resource<E, A, R>,
  ): Delegation &
    AsyncIterableIterator<
      Left<ExitError<E, unknown, unknown, R>>,
      Awaited<A>,
      unknown
    >

  /** Preserve all possible values and failures when selecting a description dynamically. */
  acquire<D extends Resource<unknown, unknown, unknown>>(
    description: D,
  ): Delegation &
    AsyncIterableIterator<
      Left<ExitError<OpenError<D>, unknown, unknown, CloseError<D>>>,
      ResourceValue<D>,
      unknown
    >

  /**
   * Open a disposable resource on `yield*`. The scope calls its async
   * or synchronous disposer after child work has finished.
   *
   * @param factory - Receives the scope signal and may return a resource,
   * an `Either` or a promise of either.
   */
  acquire<const T extends DisposableResult>(
    factory: (signal: ScopeSignal) => T | PromiseLike<T>,
    release?: undefined,
  ): AcquisitionEffect<T>

  /**
   * Open a resource on `yield*` and register its release before returning
   * it to the caller. A failed factory short-circuits the scope. A resource
   * that arrives after cancellation is released without reaching the caller.
   *
   * @param factory - Opens the resource using the scope signal.
   * @param release - Called with the unwrapped resource. Required for
   * resources without a disposal method. Pass a callback for void cleanup
   * or a release object when the callback returns a typed outcome.
   */
  acquire<const T>(
    factory: (signal: ScopeSignal) => T,
    release: (resource: AcquiredValue<T>) => void | PromiseLike<void>,
  ): AcquisitionEffect<T>
  /** A returned Left becomes a primary or secondary release failure. */
  acquire<const T, const R extends ReleaseResult | PromiseLike<ReleaseResult>>(
    factory: (signal: ScopeSignal) => T,
    options: { readonly release: (resource: AcquiredValue<T>) => R },
  ): AcquisitionEffect<T, R>

  /**
   * Start an ordinary or async generator task on `yield*`.
   * Its failure stops the owning scope even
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
  // Synchronous outcomes need no generator check. Keep the two return
  // signatures inline to avoid instantiating an extra type per child.
  spawn<R extends Either<unknown, unknown>>(
    task: (signal: ScopeSignal) => R,
  ): Delegation &
    AsyncIterableIterator<
      Left<ExitError<TaskError<R>, unknown, unknown, TaskRelease<R>>>,
      SpawnedTask<TaskError<R>, TaskValue<R>, TaskRelease<R>>,
      unknown
    >
  spawn<R extends TaskResult<unknown, unknown, unknown>>(
    task: (signal: ScopeSignal) => R & TaskReturn<R>,
  ): Delegation &
    AsyncIterableIterator<
      Left<ExitError<TaskError<R>, unknown, unknown, TaskRelease<R>>>,
      SpawnedTask<TaskError<R>, TaskValue<R>, TaskRelease<R>>,
      unknown
    >

  /**
   * Start a child immediately and wait for cleanup. A generator can
   * delegate steps directly to its child signal. Inspect the result
   * locally or propagate it with `yield*`. Use `spawn` when a child
   * failure must interrupt the parent without a join.
   */
  fork<R extends TaskResult<unknown, unknown, unknown>>(
    task: (signal: ScopeSignal) => R & TaskReturn<R>,
  ): OutcomePromise<ScopedExit<TaskErrors<R>, TaskValue<R>>>

  /** Supply explicit error and success types for a child task. */
  fork<E, A>(task: ScopeTask<E, A>): OutcomePromise<Exit<E, A>>

  /**
   * Start all tasks together and return their values in input order.
   * The first failure cancels unfinished siblings and waits for their
   * cleanup. An empty input succeeds with an empty tuple.
   */
  forkAll<const T extends Group<T>>(
    tasks: NamedInputs<T> & CheckedGroup<T>,
  ): OutcomePromise<ScopedExit<ScopeTaskError<Member<T>>, ScopeTaskValues<T>>>

  /**
   * Take the first success and cancel the remaining tasks. If every
   * task fails, return all failures in input order. An empty input
   * fails with AllFailed and an empty errors tuple. Cleanup failures can override a win.
   */
  forkFirst<const T extends Group<T>>(
    tasks: T & Tasks & CheckedGroup<T>,
  ): OutcomePromise<
    Exit<
      FailedGroup<ScopeTaskErrors<Extract<T, Tasks>>>,
      ScopeTaskValue<Member<T>>
    >
  >

  /**
   * Take the first outcome, success or failure. Cancel and join
   * unfinished siblings before returning. Cleanup failures can override
   * a success or accompany a failure. Empty input yields `Rejected`.
   */
  forkRace<const T extends Group<T>>(
    tasks: T & Tasks & CheckedGroup<T>,
  ): OutcomePromise<
    ScopedExit<ScopeTaskError<Member<T>>, ScopeTaskValue<Member<T>>>
  >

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
   * An async generator worker can delegate directly to its child signal.
   * The scope closes before the completion is delivered.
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
  forkEach<Input, R extends TaskResult<unknown, unknown, unknown>>(
    items: ItemSource<Input>,
    options: ForkEachOptions,
    task: (
      item: Input,
      signal: ScopeSignal,
      index: number,
    ) => R & TaskReturn<R>,
  ): ForkEachIterator<Input, TaskError<R>, TaskValue<R>, TaskRelease<R>>

  /** Supply explicit input, error and success types for a worker. */
  forkEach<Input, E, A>(
    items: ItemSource<Input>,
    options: ForkEachOptions,
    task: ForkEachTask<Input, E, A>,
  ): ForkEachIterator<Input, E, A>
}
