import type {
  Delegation,
  Owned,
  ScopedStep,
  ItemSource,
  TaskReturn,
  PlainReturn,
} from './iteration.ts'
import type { NamedInputs, NamedMember } from './named-inputs.ts'
import type { Resource } from './resource.ts'
import type { Selected, SelectSource } from './select.ts'

import {
  delegable,
  pendingValue,
  type DelegablePromise,
} from './delegable-promise.ts'
import {
  type Either,
  type InferE,
  type InferA,
  type Left,
  type Right,
  isEither,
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
 * Describe an unexpected throw or promise rejection.
 *
 * @param cause - Original thrown value.
 *
 * @example
 * ```ts
 * left(rejected(new Error("offline")))
 * ```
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
 * One failed cleanup operation. Two releases can return the same cause.
 * Each gets its own incident so that a join can distinguish them from
 * two references to the same failure.
 *
 * @typeParam C - Error returned by a release or a captured {@link Rejected}.
 */
export type Incident<C> = {
  /** The error reported by this particular release. */
  readonly cause: C
}

/**
 * One or more cleanup incidents in reporting order.
 *
 * @typeParam C - Union of the causes in the list.
 */
export type Incidents<C> = readonly [Incident<C>, ...Incident<C>[]]

/**
 * Cleanup failed after the operation succeeded. Retrying the operation
 * could repeat a write that already took effect.
 *
 * @typeParam C - Causes reported by the failed releases.
 * @see {@link cleanupFailed} to construct a report.
 */
export type CleanupFailed<C = unknown> = {
  readonly _tag: 'CleanupFailed'
  /** Every failed release, including the first. */
  readonly failures: Incidents<C>
}

/**
 * The operation failed and cleanup failed as well. Inspect `error` for
 * the original failure and `suppressed` for the additional incidents.
 *
 * @typeParam Error - Primary failure that stopped the operation.
 * @typeParam C - Causes reported during cleanup.
 * @see {@link suppressed} to construct a report.
 */
export type Suppressed<out Error = unknown, out C = unknown> = {
  readonly _tag: 'Suppressed'
  /** The failure that preceded cleanup. */
  readonly error: Error
  /** Cleanup failures in reporting order. */
  readonly suppressed: Incidents<C>
}

/**
 * Record one failed release. Create an incident when the failure occurs
 * and reuse it when forwarding that failure through another join.
 *
 * @param cause - Error returned by the release or a captured rejection.
 * @returns A fresh incident, even if another release returned the same cause.
 */
export function incident<C>(cause: C): Incident<C> {
  return { cause }
}

// A fixed item at either end proves that the list is nonempty.
type Causes =
  | readonly [unknown, ...unknown[]]
  | readonly [...unknown[], unknown]

function incidents<const C extends Causes>(causes: C): Incidents<C[number]> {
  const entries: [Incident<C[number]>, ...Incident<C[number]>[]] = [
    incident(causes[0]),
  ]
  for (let i = 1; i < causes.length; i++) entries.push(incident(causes[i]))
  return entries
}

/**
 * Report failed releases after the operation itself succeeded.
 * Use {@link suppressed} when the operation also failed.
 *
 * @param causes - One or more cleanup errors in observation order.
 * @returns A report with one incident per supplied cause.
 *
 * @example
 * ```ts
 * const result = left(cleanupFailed(["close failed"]))
 * // result.error.failures[0].cause is "close failed"
 * ```
 */
export function cleanupFailed<const C extends Causes>(
  causes: C,
): CleanupFailed<C[number]> {
  return { _tag: 'CleanupFailed', failures: incidents(causes) }
}

/**
 * Keep the primary failure and the additional errors encountered during cleanup.
 *
 * @param error - Primary failure.
 * @param causes - One or more cleanup errors in observation order.
 * @returns A report with the primary error and one incident per supplied cause.
 *
 * @example
 * ```ts
 * const result = left(suppressed("write failed", ["close failed"]))
 * // result.error.error is "write failed"
 * // result.error.suppressed[0].cause is "close failed"
 * ```
 */
export function suppressed<const E, const C extends Causes>(
  error: E,
  causes: C,
): Suppressed<E, C[number]> {
  return { _tag: 'Suppressed', error, suppressed: incidents(causes) }
}

/**
 * Cancellation reason sent to unfinished siblings when a task wins
 * `forkFirst` or `forkRace` with a `Right`.
 */
export type SiblingSettled = {
  readonly _tag: 'SiblingSettled'
}

/**
 * Shared reason for cancellation by a successful sibling.
 *
 * A losing task can check `signal.reason === siblingSettled`.
 */
export const siblingSettled: SiblingSettled = /* @__PURE__ */ Object.freeze({
  _tag: 'SiblingSettled',
})

/**
 * Cancellation reason sent to unfinished workers when their consumer
 * closes the `forkEach` iterator early, for example with `break`.
 */
export type ForkEachStopped = {
  readonly _tag: 'ForkEachStopped'
}

/**
 * Shared reason for early termination of a `forkEach` loop.
 *
 * A worker can check `signal.reason === forkEachStopped`.
 */
export const forkEachStopped: ForkEachStopped = /* @__PURE__ */ Object.freeze({
  _tag: 'ForkEachStopped',
})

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
 * Describe cancellation while preserving its reason.
 *
 * @param reason - Value supplied when the signal was aborted.
 *
 * @example
 * ```ts
 * left(aborted("window closed"))
 * ```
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
 * After success, {@link CleanupFailed} holds the incidents on its own.
 * Each incident carries a typed release error or a rejected defect.
 *
 * @typeParam E - Domain failures returned or propagated by the operation.
 * @typeParam Release - Additional errors returned by typed release callbacks.
 * @typeParam Reason - The value supplied when cancelling the operation.
 * @typeParam Cause - The value captured from a throw or rejection.
 */
export type ExitError<
  E = never,
  Release = never,
  Reason = unknown,
  Cause = unknown,
> = E | ScopeFailure<E, Release, Reason, Cause>

type ScopeFailure<E, Release, Reason = unknown, Cause = unknown> =
  | Aborted<Reason>
  | Rejected<Cause>
  | CleanupFailed<Release | Rejected<Cause>>
  | Suppressed<E | Aborted<Reason> | Rejected<Cause>, Release | Rejected<Cause>>

/**
 * The settled result of a scope or child task.
 *
 * A `Right` holds the success value. A `Left` holds an {@link ExitError}.
 * Even `Exit<never, A>` can report cancellation, rejection or cleanup failure.
 *
 * @typeParam E - Domain failures.
 * @typeParam A - Success value.
 * @typeParam Release - Additional errors returned by typed release callbacks.
 * @typeParam Reason - Cancellation reason.
 * @typeParam Cause - Captured exception or rejection.
 */
export type Exit<
  E = never,
  A = void,
  Release = never,
  Reason = unknown,
  Cause = unknown,
> = Either<ExitError<E, Release, Reason, Cause>, A>

// Treat an untyped operation result like unknown before looking for a live
// outcome. Applying this to the whole input preserves explicit Left<any>
// and Right<any> payloads, and keeps typed unions distributive.
export type InputValue<T> = 0 extends 1 & T ? unknown : T

/** Inspect a synchronous return without awaiting promises held as data. */
export type DirectError<T> =
  T extends Left<any> ? T['error'] : T extends Owned<infer E> ? E : never

/** Unwrap one outcome layer, leaving ordinary values alone. */
type OutcomeValue<T> =
  T extends Left<any> ? never : T extends Right<infer A> ? A : T

/**
 * Inspect a result locally before deciding whether to propagate it.
 * A thrown value or rejected promise becomes `Left<Rejected>`.
 */
type Captured<T, E> = Either<
  InferE<InputValue<T>> | E | Rejected,
  OutcomeValue<InputValue<T>>
>
type CapturedWork<T, E> = [Extract<T, PromiseLike<unknown>>] extends [never]
  ? Captured<T, E>
  : // A promise-returning function can throw before producing its promise.
    | Left<E | Rejected>
    | (T extends PromiseLike<unknown>
        ? DelegablePromise<Captured<Awaited<T>, E>>
        : Captured<T, E>)

type Capture = {
  /**
   * Keep an existing outcome, including its exact branch, by identity.
   *
   * @param value - Live outcome.
   *
   * @example
   * ```ts
   * const hit = right(1)
   * capture(hit) === hit
   * ```
   */
  <T extends Either<unknown, unknown>>(value: T): T
  /**
   * Start work once now. A synchronous throw produces an immediate Left.
   * Await the result when the operation may be asynchronous.
   *
   * @param work - Operation returning a value, outcome or promise.
   * @param onReject - Maps throws and rejections. A throwing mapper produces `Rejected`.
   *
   * @example
   * ```ts
   * const url = capture(() => new URL("invalid"), () => "BadUrl")
   * ```
   */
  <T, const E = never>(
    work: () => T,
    onReject?: (cause: unknown) => E,
  ): CapturedWork<T, E>
  /**
   * Observe a pending operation. An existing Left bypasses the mapper.
   *
   * @param promise - Operation already in progress.
   * @param onReject - Maps throws and rejections. A throwing mapper produces `Rejected`.
   *
   * @example
   * ```ts
   * const result = await capture(Promise.reject("offline"))
   * ```
   */
  <T, const E = never>(
    promise: PromiseLike<T>,
    onReject?: (cause: unknown) => E,
  ): DelegablePromise<Captured<Awaited<T>, E>>
}

/**
 * Run once and inspect the outcome locally. Plain values become Right and
 * existing outcomes pass through. Throws and rejections default to `Rejected`.
 *
 * @example
 * ```ts
 * const url = capture(() => new URL("invalid"))
 * if (url._tag === "Left") console.log(url.error.cause)
 * ```
 */
export const capture: Capture = ((
  input: unknown,
  onReject?: (cause: unknown) => unknown,
) => {
  let value: unknown
  try {
    value = typeof input === 'function' ? (input as () => unknown)() : input
    if (isEither(value)) return value

    const pending = pendingValue(value)
    if (pending) {
      const fail = onReject ? rejectionHandler(onReject) : toRejectedLeft
      return delegable(pending.then(finishCaptured, fail))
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

type TaskBody<E, A, Release, Guard> =
  | Either<E, A>
  | (AsyncGenerator<ScopedStep<ExitError<E, Release>, unknown>, A, unknown> &
      Guard)

// Claim a direct handle before the task's first await. Promise assimilation
// must still leave a handle returned by an async helper unread.
type TaskResult<E, A, Release, Guard = PlainReturn<A>> =
  | Fork<Exit<E, A, Release>>
  | TaskBody<E, A, Release, Guard>
  | PromiseLike<TaskBody<E, A, Release, Guard>>

/**
 * Run one operation in a child scope. Return an outcome, return a fork
 * directly or delegate steps in an async generator. The parent joins the
 * child before releasing resources.
 *
 * @param signal - Child signal to pass to cancellable work.
 *
 * @example
 * ```ts
 * await scoped(async function* (s) {
 *   const read: ScopeTask<never, number> = () => right(42)
 *   const count = yield* s.fork(read)
 * })
 * ```
 */
export type ScopeTask<out E, out A, out Release = never> = (
  signal: ScopeSignal,
) => TaskResult<E, A, Release>

/**
 * A child you can join. A spawned child's failure still interrupts its
 * owner when you join it. A fork lets you handle the failure locally.
 *
 * @typeParam T - Exact exit observed by joining the child.
 */
export interface Child<T extends Either<unknown, unknown>> {
  /**
   * Wait for the child to finish and release its resources. Repeated calls
   * return the same promise. Joining a fork claims its result.
   *
   * @example
   * ```ts
   * await scoped(async function* () {
   *   const child = yield* spawn(() => right(42))
   *   const answer = yield* child.join()
   * })
   * ```
   */
  join(): DelegablePromise<T>
}

/**
 * A child started immediately by a scope. Delegating the fork directly
 * claims its result just like calling `join()`.
 *
 * @typeParam T - Exact exit reported by the child.
 *
 * @example
 * ```ts
 * await scoped(async function* (s) {
 *   const child = s.fork(() => right(42))
 *   return yield* child
 * })
 * ```
 */
export interface Fork<T extends Either<unknown, unknown>>
  extends
    Child<T>,
    Delegation,
    AsyncIterable<Left<InferE<T>>, Awaited<InferA<T>>> {}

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
 * Process one item in a child scope. The child closes before the caller
 * receives its completion.
 *
 * @param item - Input pulled from the source.
 * @param signal - Child signal cancelled when the loop closes early.
 * @param index - Zero-based input position, independent of completion order.
 *
 * @example
 * ```ts
 * await scoped(async function* (s) {
 *   const scale: ForkEachTask<number, never, number> = n => right(2 * n)
 *   for await (const job of s.forkEach([1, 2], { concurrency: 2 }, scale)) {
 *     console.log(job.result)
 *   }
 * })
 * ```
 */
export type ForkEachTask<in Input, out E, out A, out Release = never> = (
  item: Input,
  signal: ScopeSignal,
  index: number,
) => TaskResult<E, A, Release>

/** One worker outcome paired with the input that produced it. */
export type ForkEachCompletion<Input, E, A, Release = never> = Completion<
  Input,
  ExitError<E, Release>,
  A
>
type Completion<out Input, out Failure, out A> = {
  /** The original input given to the worker. */
  readonly item: Input

  /** Zero-based position in the source. */
  readonly index: number

  /** The worker outcome after its scope has closed. */
  readonly result: Either<Failure, A>
}

/**
 * A single-use stream of worker completions in settlement order.
 *
 * The first pull starts the workers. Leaving a `for await` loop early or
 * disposing the iterator cancels unfinished work and waits for teardown.
 * Use `await using` when pulling manually.
 */
export type ForkEachIterator<Input, E, A, Release = never> = WorkerCompletions<
  Input,
  ExitError<E, Release>,
  A
>
type WorkerCompletions<Input, Failure, A> = AsyncIterableIterator<
  Completion<Input, Failure, A>
> &
  AsyncDisposable

/** The incident cause carried by an outer CleanupFailed or Suppressed report. */
export type CleanupCause<E> = E extends
  | CleanupFailed<infer C>
  | Suppressed<unknown, infer C>
  ? C
  : unknown extends E
    ? unknown
    : E extends object
      ? [E & (Suppressed | CleanupFailed)] extends [never]
        ? never
        : unknown
      : never

/** The primary error of a report. A standalone cleanup failure has none. */
export type PrimaryError<E> =
  E extends Suppressed<infer P> ? P : Exclude<E, CleanupFailed>
type ReleaseError<E> = E extends
  | CleanupFailed<infer C>
  | Suppressed<unknown, infer C>
  ? Exclude<C, Rejected>
  : never

type DomainError<E> = Exclude<
  E,
  Aborted | Rejected | Suppressed | CleanupFailed
>

/**
 * Failures a scope can report after propagating the body's errors and
 * releasing its resources. Existing reports contribute their primary errors
 * and cleanup causes to the corresponding parts of the final report.
 *
 * @typeParam E - Failures propagated by the body.
 * @typeParam Release - Additional errors returned by the scope's releases.
 */
export type ScopedError<E, Release = never> =
  | DomainError<E>
  | ScopeFailure<
      Exclude<PrimaryError<E>, Aborted | Rejected>,
      ReleaseError<E> | Release
    >

/**
 * Settled scope result inferred from the body and its delegated operations.
 * Use Exit when every primary error can also occur on its own. A primary
 * found only inside Suppressed must stay inside that report.
 *
 * @typeParam E - Failures propagated by the body, including cleanup reports.
 * @typeParam A - Value delivered on success.
 */
export type ScopedExit<E, A> = [
  Exclude<PrimaryError<E>, DomainError<E> | Aborted | Rejected>,
] extends [never]
  ? Exit<DomainError<E>, A, ReleaseError<E>>
  : Either<ScopedError<E>, A>

// A description splits opening and cleanup for later composition. Keep
// envelopes that carry more information than the ordinary exit would.
export type ScopedResource<E, A, R = ReleaseError<E>> = Resource<
  Exclude<E, ScopeFailure<E, R>>,
  A,
  R
>

// A synchronous Left already establishes the error and has no success
// value. Avoid instantiating the async task machinery for each such tag.
export type TaskErrors<T> =
  T extends Left<infer E> ? E : SettledTaskErrors<Awaited<T>>
type SettledTaskErrors<R> =
  R extends AsyncGenerator<infer Eff, unknown, unknown>
    ? DirectError<Eff>
    : DirectError<R>

export type TaskValue<T> =
  T extends Left<unknown> ? never : SettledTaskValue<Awaited<T>>
type SettledTaskValue<R> =
  R extends AsyncGenerator<unknown, infer Ret, unknown>
    ? Ret
    : R extends Right<infer A>
      ? A
      : never

// Read the actual join result, including a promise held as success data.
// Broadcast consumers can return arbitrary data and skip this conversion.
type Joined<T> = T extends Fork<infer R> ? R : T

// Groups infer a tuple of callbacks. Reuse the same outcome inference as
// fork, spawn and forkEach for each callback's return type.
type ScopeTaskError<T extends ScopeTask<any, unknown, any>> = TaskErrors<
  Joined<ReturnType<T>>
>
type ScopeTaskValue<T extends ScopeTask<any, unknown, any>> = TaskValue<
  Joined<ReturnType<T>>
>

// A mapped tuple through a filtered generic is only known to be an array
// once its task group has been inferred.
type FailedGroup<T> = T extends readonly unknown[] ? AllFailed<T> : never
/** Every candidate failed. The errors follow input order. */
export type AllFailed<Errors extends readonly unknown[]> = {
  readonly _tag: 'AllFailed'
  readonly errors: Errors
}

// Give tuple siblings a contextual signal even when a preceding callback
// needs its own context to infer the result of a nested group.
type Tasks = readonly ScopeTask<any, unknown, any>[]
// Keep the generator return context generic until the callback is inferred.
// TaskReturn then checks the actual return slot, including mixed task groups.
type InferredTask<A> = TaskResult<unknown, A, unknown, unknown>
type TaskCallback<A> = (signal: ScopeSignal) => InferredTask<A>
type Group<T, A = unknown> = object & { [K in keyof T]: TaskCallback<A> }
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
  -readonly [K in keyof T]: ScopedError<ScopeTaskError<T[K]>>
}

// A release owns the raw handle. An async delegator receives its settled
// value. T has already crossed the factory's await before unwrapping.
export type AcquiredValue<T> = OutcomeValue<InputValue<Awaited<T>>>
export type DelegatedValue<T> = UnwrapDelegated<InputValue<T>>
type UnwrapDelegated<T> =
  T extends Left<any> ? never : T extends Right<infer A> ? Awaited<A> : T
export type AcquisitionError<T> = DirectError<InputValue<Awaited<T>>>

export type DisposableResult =
  | Disposable
  | AsyncDisposable
  | Either<unknown, Disposable | AsyncDisposable>
/**
 * A request delegated to the enclosing scope with `yield*`.
 *
 * @typeParam Failure - Failures the scope must account for.
 * @typeParam A - Value returned to the generator.
 *
 * @example
 * ```ts
 * const open = () => acquire(() => new DisposableStack())
 * const result = await scoped(async function* () {
 *   const stack = yield* open()
 *   return stack.disposed
 * })
 * ```
 */
export interface OwnedStep<Failure, A> extends Delegation {
  [Symbol.asyncIterator](): AsyncIterator<Owned<Failure>, A, unknown>
}
type AcquisitionEffect<T, R = void> = OwnedStep<
  ScopedError<AcquisitionError<T>, AcquisitionError<R>>,
  DelegatedValue<Awaited<T>>
>
type Spawn<
  R,
  T extends Either<unknown, unknown> = ScopedExit<
    TaskErrors<Joined<R>>,
    TaskValue<Joined<R>>
  >,
> = OwnedStep<InferE<T>, Child<T>>

type ReleaseResult = Either<unknown, void>

export interface Acquire {
  /**
   * Open a disposable on delegation. Children finish before the scope calls
   * the async or synchronous disposer.
   *
   * @param factory - Opens a disposable or returns a failed outcome.
   * @param release - Leave undefined to use the native disposal method.
   *
   * @example
   * ```ts
   * await scoped(async function* () {
   *   const stack = yield* acquire(() => new DisposableStack())
   *   stack.defer(() => console.log("closed"))
   * })
   * ```
   */
  <const T extends DisposableResult>(
    factory: (signal: ScopeSignal) => T | PromiseLike<T>,
    release?: undefined,
  ): AcquisitionEffect<T>

  /**
   * Register cleanup before delivering the value. A late success after
   * cancellation is released without resuming the caller. For a promised
   * Right payload, cleanup receives the original promise and delegation
   * delivers its resolved value.
   *
   * @param factory - Opens a value or returns an outcome, optionally asynchronously.
   * @param release - Runs once on close. Use `{ release }` for typed failures.
   *
   * @example
   * ```ts
   * await scoped(async function* () {
   *   const controller = yield* acquire(() => new AbortController(), c => c.abort())
   * })
   * ```
   */
  <const T>(
    factory: (signal: ScopeSignal) => T,
    release: (resource: AcquiredValue<T>) => void | PromiseLike<void>,
  ): AcquisitionEffect<T>
  /**
   * Include cleanup failures in the scope exit. A release Left appears in
   * CleanupFailed after success or in Suppressed alongside an earlier failure.
   *
   * @param factory - Opens the resource.
   * @param options - Provide a `release` callback returning an outcome.
   *
   * @example
   * ```ts
   * await scoped(async function* () {
   *   const id = yield* acquire(() => "lease", { release: () => left("Lost") })
   * })
   * ```
   */
  <const T, const R extends ReleaseResult | PromiseLike<ReleaseResult>>(
    factory: (signal: ScopeSignal) => T,
    options: { readonly release: (resource: AcquiredValue<T>) => R },
  ): AcquisitionEffect<T, R>
}

export interface StartDependent {
  /**
   * Start a child on delegation. Even without a join, a child failure stops
   * the owner. Keep the handle when you also need its value.
   *
   * @param task - Child operation returning an outcome.
   *
   * @see {@link ScopeSignal.fork}
   *
   * @example
   * ```ts
   * await scoped(async function* () {
   *   const child = yield* spawn(() => right(42))
   *   const value = yield* child.join()
   * })
   * ```
   */
  <R extends Either<unknown, unknown>>(
    task: (signal: ScopeSignal) => R,
  ): Spawn<R>
  /**
   * Start work whose failure must interrupt the owner. The owner joins the
   * child before releasing its resources, even if you discard the handle.
   *
   * @param task - Operation running in its own child scope.
   *
   * @see {@link ScopeSignal.fork}
   *
   * @example
   * ```ts
   * await scoped(async function* () {
   *   yield* spawn(async function* () {
   *     yield* acquire(() => new DisposableStack())
   *     return "ready"
   *   })
   * })
   * ```
   */
  <const A, F extends TaskCallback<A>>(
    task: F & TaskReturn<ReturnType<F>>,
  ): Spawn<ReturnType<F>>
}

/**
 * An `AbortSignal` for starting child tasks and readers. The scope
 * running `yield*` owns `acquire` and `spawn`, even across a closure.
 * Pass it to cancellable I/O. Shutdown joins unfinished work before
 * releasing resources in reverse order.
 *
 * @example
 * ```ts
 * await scoped(async function* (s) {
 *   const response = yield* attempt(() => fetch("https://example.org", { signal: s }))
 *   return response.status
 * })
 * ```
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
   *
   * @param source - Opens one stream with a cancellation signal.
   * @param consumers - Named readers, each with its own cursor and child scope.
   * @param options - Set `maxLag` to bound each reader’s backlog.
   *
   * @example
   * ```ts
   * await scoped(async function* (s) {
   *   const source = async function* () { yield 1; yield 2 }
   *   const totals = yield* s.broadcast(source, {
   *     async sum(items) {
   *       let n = 0
   *       for await (const item of items) n += item
   *       return n
   *     },
   *     async first(items) { for await (const item of items) return item },
   *   }, { maxLag: 2 })
   * })
   * ```
   */
  readonly broadcast: import('./broadcast.ts').Broadcast

  /**
   * Start a child immediately. Await `job.join()` to handle failure locally or
   * delegate with `yield*` to propagate it after child cleanup. If nobody
   * takes the result, the parent retains cleanup failures. Call `join()`
   * when a native promise is needed.
   *
   * @param task - Operation to run with a child signal.
   *
   * @see {@link spawn}
   *
   * @example
   * ```ts
   * await scoped(async function* (s) {
   *   const exit = await s.fork(() => left("Busy")).join()
   *   if (exit._tag === "Left") console.log(exit.error)
   * })
   * ```
   */
  fork<const A, F extends TaskCallback<A>>(
    task: F & TaskReturn<ReturnType<F>>,
  ): Fork<ScopedExit<ScopeTaskError<F>, ScopeTaskValue<F>>>

  /**
   * Start a child immediately. Await `job.join()` to handle failure locally or
   * delegate with `yield*` to propagate it after child cleanup. If nobody
   * takes the result, the parent retains cleanup failures. Call `join()`
   * when a native promise is needed.
   *
   * @param task - Operation to run with a child signal.
   *
   * @see {@link spawn}
   *
   * @example
   * ```ts
   * await scoped(async function* (s) {
   *   const exit = await s.fork(() => left("Busy")).join()
   *   if (exit._tag === "Left") console.log(exit.error)
   * })
   * ```
   */
  fork<E, A>(task: ScopeTask<E, A>): Fork<Exit<E, A>>

  /**
   * Start all tasks together and return their values in input order.
   * The first failure cancels unfinished siblings and waits for their
   * cleanup. An empty input succeeds with an empty tuple.
   *
   * @param tasks - Tuple or named group of child tasks.
   *
   * @example
   * ```ts
   * await scoped(async function* (s) {
   *   const { count } = yield* s.forkAll({ count: () => right(2) })
   * })
   * ```
   */
  forkAll<const A, const T extends Group<T, A>>(
    tasks: NamedInputs<T> &
      (T extends Tasks ? readonly unknown[] : unknown) &
      CheckedGroup<T>,
  ): Fork<ScopedExit<ScopeTaskError<Member<T>>, ScopeTaskValues<T>>>

  /**
   * Take the first success and cancel the remaining tasks. If every
   * task fails, return all failures in input order. An empty input
   * fails with AllFailed and an empty errors tuple. Cleanup failures can override a win.
   *
   * @param tasks - Candidates in the order used to report failures.
   *
   * @example
   * ```ts
   * await scoped(async function* (s) {
   *   const value = yield* s.forkFirst([() => left("miss"), () => right(1)])
   * })
   * ```
   */
  forkFirst<const A, const T extends Group<T, A>>(
    tasks: T & readonly unknown[] & CheckedGroup<T>,
  ): Fork<
    Exit<
      FailedGroup<ScopeTaskErrors<Extract<T, Tasks>>>,
      ScopeTaskValue<Member<T>>
    >
  >

  /**
   * Take the first outcome, success or failure. Cancel and join
   * unfinished siblings before returning. Cleanup failures can override
   * a success or accompany a failure. Empty input yields `Rejected`.
   *
   * @param tasks - Tasks competing to settle first.
   *
   * @example
   * ```ts
   * const result = await scoped(s =>
   *   s.forkRace([() => right("east"), () => right("west")])
   * )
   * // result: Exit<never, "east" | "west">
   * ```
   */
  forkRace<const A, const T extends Group<T, A>>(
    tasks: T & readonly unknown[] & CheckedGroup<T>,
  ): Fork<ScopedExit<ScopeTaskError<Member<T>>, ScopeTaskValue<Member<T>>>>

  /**
   * Read named sources fairly as `[name, item]` pairs. Each source
   * has at most one pending read or ready item. A yielded `Left` is
   * data for the caller. A thrown read fails the scope.
   *
   * Leaving the loop cancels pending reads and joins the readers.
   *
   * @param sources - Named factories receiving a cancellation signal.
   *
   * @example
   * ```ts
   * await scoped(async function* (s) {
   *   const events = s.select({ ticks: async function* () { yield 1 } })
   *   for await (const [name, tick] of events) console.log(name, tick)
   * })
   * ```
   */
  select<const S extends { [K in keyof S]: SelectSource }>(
    sources: S,
  ): AsyncIterableIterator<Selected<S>, void> & AsyncDisposable

  /**
   * Read lazily and deliver each worker’s exit after its child scope closes.
   * A failed worker is an item for the caller to handle. Breaking the loop
   * cancels outstanding workers and closes the source. A source failure stops the scope.
   *
   * @param items - Synchronous or asynchronous input.
   * @param options - Set `concurrency` to bound active workers.
   * @param task - Receives the item, child signal and input index.
   *
   * @example
   * ```ts
   * await scoped(async function* (s) {
   *   const jobs = s.forkEach([1, 2], { concurrency: 2 }, n => right(n * 2))
   *   for await (const { index, result } of jobs) console.log(index, yield* result)
   * })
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
  ): WorkerCompletions<
    Input,
    ScopedError<TaskErrors<Joined<R>>>,
    TaskValue<Joined<R>>
  >

  /**
   * Read lazily and deliver each worker’s exit after its child scope closes.
   * A failed worker is an item for the caller to handle. Breaking the loop
   * cancels outstanding workers and closes the source. A source failure stops the scope.
   *
   * @param items - Synchronous or asynchronous input.
   * @param options - Set `concurrency` to bound active workers.
   * @param task - Receives the item, child signal and input index.
   *
   * @example
   * ```ts
   * async function* double<E = never>(row: Either<E, number>) {
   *   return 2 * (yield* row)
   * }
   * await scoped(async function* (s) {
   *   const rows = [right(1), left({ _tag: "Missing" })]
   *   for await (const { result } of s.forkEach(rows, { concurrency: 2 }, double)) {
   *     console.log(yield* recover(result, { Missing: () => right(0) }))
   *   }
   * })
   * ```
   */
  forkEach<Input, E, A>(
    items: ItemSource<Input>,
    options: ForkEachOptions,
    task: ForkEachTask<Input, E, A>,
  ): ForkEachIterator<Input, E, A>
}
