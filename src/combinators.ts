import type { SyncSequence } from './iteration.ts'

import {
  type AllFailed,
  type Rejected,
  type CleanupCause,
  type Suppressed,
  type CleanupFailed,
  type PrimaryError,
  cleanupFailed,
  toRejectedLeft,
} from './async.ts'
import { delegable, type DelegablePromise } from './delegable-promise.ts'
import {
  type Either,
  type Left,
  type Right,
  isEither,
  isLeft,
  type InferA,
  type InferE,
  left,
  right,
} from './either.ts'
import {
  inputKeys,
  namedValues,
  type NamedInputs,
  type NamedMember,
} from './named-inputs.ts'
import {
  type RetainedCleanup,
  retainCleanup,
  leftFromCleanupFailures,
  withSuppressed,
} from './scope-cleanup.ts'

export { either } from './flow.ts'
export { scoped } from './scope.ts'
export { deadline, retry, type Timeout } from './scope-bounds.ts'
export { validate, type Check, type ChecksFailed } from './validation.ts'

// A callable supplies the same sequence lazily. Neither consumer sends
// anything back to the producer or interprets its final return as an item.
type Outcomes<T> = SyncSequence<T, void> | (() => SyncSequence<T, void>)

// A partition has a destination for successes. A search returns the
// first success instead. Both consume each step once and close on exit.
function scan(
  source: Outcomes<Either<unknown, unknown>>,
  onFailure: (failure: Left<unknown>) => void,
  values?: unknown[],
): Right<unknown> | undefined {
  try {
    // Direct arrays are indexed batches, just as in collect. A factory
    // or other iterable hands us a cursor whose close may itself fail.
    if (Array.isArray(source)) {
      for (let index = 0; index < source.length; index++) {
        const outcome: Either<unknown, unknown> = source[index]
        if (outcome._tag === 'Left') onFailure(outcome)
        else return right(outcome.value)
      }
      return
    }
    const items = typeof source === 'function' ? source() : source
    const iterator = items[Symbol.iterator]()
    for (;;) {
      const step = iterator.next()
      if (step.done) return
      let winner: Right<unknown> | undefined
      try {
        const outcome = step.value
        if (outcome._tag === 'Left') {
          onFailure(outcome)
          continue
        }
        if (values) {
          values.push(outcome.value)
          continue
        }
        winner = right(outcome.value)
      } catch (cause) {
        onFailure(toRejectedLeft(cause))
      }
      const cleanup = closeSequence(iterator)
      if (!cleanup) return winner
      onFailure(cleanup)
      return
    }
  } catch (cause) {
    onFailure(toRejectedLeft(cause))
    return
  }
}

// A winner or unreadable item ends iteration. Repeated return calls
// unwind suspended finalizers without interpreting their yields as items.
// Only this boundary can distinguish a failed close from a failed pull.
function closeSequence(
  iterator: Iterator<unknown>,
): Left<CleanupFailed<Rejected>> | undefined {
  try {
    let closed = iterator.return?.()
    while (closed?.done === false) closed = iterator.return?.()
    return
  } catch (cause) {
    return left(cleanupFailed([toRejectedLeft(cause).error]))
  }
}

type SearchResult<
  T,
  Indexed extends boolean,
  E = AllFailed<
    (
      | InferE<T>
      | Rejected
      | (Indexed extends true ? never : CleanupFailed<Rejected>)
    )[]
  >,
  C = CleanupCause<InferE<T>>,
> = Either<
  | E
  | ([C] extends [never] ? never : CleanupFailed<C>)
  | (Indexed extends true
      ? [C] extends [never]
        ? never
        : Suppressed<E, C>
      : Suppressed<E, C | Rejected>),
  InferA<T>
>

/** Search an array by index, stopping at the first Right. */
export function firstOf<Eff extends Either<any, any>>(
  source: readonly Eff[],
): SearchResult<Eff, true>
/**
 * Pull synchronous outcomes until the first Right. Exhaustion produces
 * AllFailed with errors in encounter order. An empty source has no errors.
 * A win after a failed release returns CleanupFailed. On exhaustion,
 * Suppressed pairs AllFailed with the incidents from the search.
 * A throwing return() fails the search and travels with AllFailed as cleanup.
 * Use a lazy iterator when later lookups should only run on a miss.
 *
 * @param source - Iterable of outcomes or generator factory.
 *
 * @example
 * ```ts
 * const result = firstOf(function* () {
 *   yield left("cache miss")
 *   yield right(42)
 * })
 * ```
 */
export function firstOf<Eff extends Either<any, any>>(
  source: Outcomes<Eff>,
): SearchResult<Eff, false>
export function firstOf(
  source: Outcomes<Either<unknown, unknown>>,
): Either<unknown, unknown> {
  const errors: unknown[] = []
  let cleanup: RetainedCleanup | undefined
  const winner = scan(source, (failure) => {
    errors.push(failure.error)
    cleanup = retainCleanup(cleanup, failure)
  })
  if (winner && !cleanup) return winner
  if (winner) return leftFromCleanupFailures(cleanup!)!
  const failure = left({ _tag: 'AllFailed', errors })
  return cleanup ? withSuppressed(failure, cleanup) : failure
}

/**
 * Success payloads and live failures, each in input order. Forward the
 * failures directly to preserve cleanup, or read their errors for reporting.
 *
 * @typeParam T - The settled outcome type of an input.
 */
export type Collected<T extends Either<unknown, unknown>> = {
  failures: (Extract<T, Left<unknown>> | Left<Rejected>)[]
  values: InferA<T>[]
}

/** Partition an array of settled outcomes by index, without opening a cursor. */
export function collect<Eff extends Either<any, any>>(
  source: readonly Eff[],
): Collected<Eff>
/**
 * Partition synchronous outcomes in one pass, retaining order in each list.
 * A producer defect ends the sequence and leaves earlier results intact.
 *
 * @param source - Synchronous iterable of outcomes or generator factory.
 *
 * @example
 * ```ts
 * const items = new Set([right(1), left("missing")])
 * const { values, failures } = collect(items)
 * ```
 */
export function collect<Eff extends Either<any, any>>(
  source: Outcomes<Eff>,
): Collected<Eff | Left<CleanupFailed<Rejected>>>
/**
 * Partition a batch into `values` and `failures` in input order. Pending inputs
 * are observed concurrently. Throws and rejections produce `Left<Rejected>`.
 *
 * @param inputs - Outcomes, promises of outcomes or thunks producing either.
 *
 * @example
 * ```ts
 * const { values, failures } = await collect([right(1), () => left("missing")])
 * ```
 */
export function collect<const T extends readonly AllInput<any, any>[]>(
  inputs: T,
): Settled<T, Collected<AwaitedAllInput<T[number]>>>
export function collect(
  source: Outcomes<Either<unknown, unknown>> | AllInput[],
): unknown {
  try {
    if (Array.isArray(source))
      return settleInputs(source, finishBatchCollection)
  } catch (cause) {
    // Even Array.isArray can throw for a revoked proxy.
    return { failures: [toRejectedLeft(cause)], values: [] }
  }
  const failures: Left<unknown>[] = []
  const values: unknown[] = []
  scan(source, (failure) => failures.push(failure), values)
  return { failures, values }
}

/**
 * A value or thunk accepted by {@link all} and {@link collect}.
 *
 * Promise rejections, rejected thenables, and synchronous throws from thunks
 * are captured as `Left<Rejected>`.
 */
export type AllInput<E = unknown, A = unknown> =
  | Either<E, A>
  | PromiseLike<Either<E, A>>
  | (() => Either<E, A> | PromiseLike<Either<E, A>>)

type AwaitedAllInput<T> = T extends () => infer R ? Awaited<R> : Awaited<T>

/** Extracts the error type from an {@link AllInput}. */
type AllError<T> = InferE<AwaitedAllInput<T>>

// Records have no static key order. Any field can follow another one.
// Ignore absent fields in unions such as { a: Job } | { b: Job }.
type Fields<T> = keyof {
  [K in keyof T as NonNullable<T[K]> extends never ? never : K]: unknown
}
type LaterField<T, K extends keyof T = Fields<T>> = K extends unknown
  ? {} extends Record<K, unknown>
    ? T[K] // index signature
    : Exclude<Fields<T>, K> extends never
      ? never
      : T[K]
  : never
type LaterInput<T> = T extends readonly [unknown, ...infer Rest]
  ? Rest[number]
  : T extends readonly unknown[]
    ? T[number]
    : T extends unknown
      ? LaterField<T>
      : never

type BatchMember<T> = T extends readonly unknown[] ? T[number] : NamedMember<T>
type BatchError<T, E = AllError<BatchMember<T>>> =
  | Rejected
  | ([CleanupCause<AllError<LaterInput<T>>>] extends [never]
      ? E
      : | Exclude<E, Suppressed | CleanupFailed>
        | ([Extract<E, CleanupFailed>] extends [never]
            ? never
            : CleanupFailed<CleanupCause<E>>)
        | Suppressed<PrimaryError<E> | Rejected, CleanupCause<E>>)

/** Extracts the success type from an {@link AllInput}. */
type AllValue<T> = InferA<AwaitedAllInput<T>>

/** Success values retain the tuple positions or object keys of the inputs. */
type AllValues<T> = {
  -readonly [K in keyof T]: AllValue<T[K]>
}

type IsAsyncAllInput<T> = T extends () => infer R
  ? R extends PromiseLike<unknown>
    ? true
    : false
  : T extends PromiseLike<unknown>
    ? true
    : false

type AsyncResult<R> = [R] extends [Either<unknown, unknown>]
  ? DelegablePromise<R>
  : Promise<R>

// An array or index signature may be empty. Only a required position
// that already holds a promise guarantees one. A thunk can throw on startup.
type RequiredAsyncKeys<T> = keyof {
  [
    K in keyof T as {} extends Pick<T, K>
      ? never
      : T[K] extends PromiseLike<unknown>
        ? K
        : never
  ]: unknown
}

type Settled<T, R> = T extends unknown
  ? true extends IsAsyncAllInput<
      T extends readonly unknown[] ? T[number] : T[keyof T]
    >
    ? [RequiredAsyncKeys<T>] extends [never]
      ? R | AsyncResult<R>
      : AsyncResult<R>
    : R
  : never

/**
 * Wait for the whole batch. Keep the first failure in input order or the
 * successful tuple. Pending inputs run concurrently. Later cleanup
 * failures accompany the primary in `Suppressed`. Throws become `Rejected`.
 *
 * @param inputs - Tuple of outcomes, promises of outcomes or thunks.
 *
 * @see {@link collect}
 *
 * @example
 * ```ts
 * const result = await all([right(2), Promise.resolve(right("Inbox"))])
 * ```
 */
export function all<const T extends readonly AllInput<any, any>[]>(
  inputs: T,
): Settled<T, Either<BatchError<T>, AllValues<T>>>
/**
 * Wait for the whole batch. Keep the first failure in input order or the
 * successful record. Pending inputs run concurrently. Later cleanup
 * failures accompany the primary in `Suppressed`. Throws become `Rejected`.
 *
 * @param inputs - Named group of outcomes, promises of outcomes or thunks.
 *
 * @see {@link collect}
 *
 * @example
 * ```ts
 * const result = await all({ count: right(2), title: () => right("Inbox") })
 * ```
 */
export function all<
  const T extends object & { [K in keyof T]: AllInput<any, any> },
>(inputs: NamedInputs<T>): Settled<T, Either<BatchError<T>, AllValues<T>>>
export function all(
  inputs:
    | readonly AllInput<any, any>[]
    | Record<PropertyKey, AllInput<any, any>>,
): unknown {
  try {
    if (Array.isArray(inputs)) {
      const length = inputs.length
      if (length === 2) return batchResult(joinPair(inputs))
      return batchResult(settleInputs(inputs, finishAll, undefined, length))
    }
    return joinRecord(inputs as Record<PropertyKey, AllInput>)
  } catch (cause) {
    return toRejectedLeft(cause)
  }
}

function joinRecord(inputs: Record<PropertyKey, AllInput>) {
  const keys = inputKeys(inputs)
  return batchResult(
    settleInputs(
      inputs,
      (results) => {
        const outcome = finishAll(results)
        return outcome._tag === 'Left'
          ? outcome
          : right(namedValues(keys, outcome.value))
      },
      keys,
    ),
  )
}

function batchResult<T extends Either<unknown, unknown>>(
  result: T | Promise<T>,
): T | DelegablePromise<T> {
  return result instanceof Promise ? delegable(result) : result
}

function settleInputs<T>(
  inputs:
    | readonly AllInput<any, any>[]
    | Record<PropertyKey, AllInput<any, any>>,
  finish: (results: Either<any, any>[]) => T,
  keys?: readonly PropertyKey[],
  size?: number,
): T | Promise<T> {
  const results: Either<any, any>[] = []
  let pending: Promise<Either<any, any>>[] | undefined
  let lastPending = -1
  let length: number
  try {
    length =
      size ?? (keys ? keys.length : (inputs as readonly AllInput[]).length)
  } catch (cause) {
    return finish([toRejectedLeft(cause)])
  }
  for (let index = 0; index < length; index++) {
    try {
      const input = (inputs as Record<PropertyKey, AllInput<any, any>>)[
        keys?.[index] ?? index
      ]!
      const value = typeof input === 'function' ? input() : input
      if (!isEither(value)) {
        // Leave a hole. Only actual promises need to participate in the join.
        const job = Promise.resolve(value).then(undefined, toRejectedLeft)
        ;(pending ??= []).push(job)
        lastPending = index
      } else results[index] = value
    } catch (cause) {
      results[index] = toRejectedLeft(cause)
    }
  }

  if (!pending) return finish(results)
  if (results.length === 0) return Promise.all(pending).then(finish)
  if (pending.length === 1) {
    return pending[0]!.then((value) => {
      results[lastPending] = value
      return finish(results)
    })
  }
  return Promise.all(pending).then((values) => {
    let next = 0
    for (let i = 0; next < values.length; i++) {
      if (!Object.hasOwn(results, i)) results[i] = values[next++]!
    }
    return finish(results)
  })
}

function pairInput(
  inputs: readonly AllInput[],
  index: number,
): Either<unknown, unknown> | Promise<Either<unknown, unknown>> {
  try {
    const input = inputs[index]!
    const item = typeof input === 'function' ? input() : input
    return isEither(item)
      ? item
      : Promise.resolve(item).then(undefined, toRejectedLeft)
  } catch (cause) {
    return toRejectedLeft(cause)
  }
}

function joinPair(inputs: readonly AllInput[]) {
  const a = pairInput(inputs, 0)
  const b = pairInput(inputs, 1)
  if (a instanceof Promise || b instanceof Promise)
    return Promise.all([a, b]).then(finishAll)
  let value: unknown
  try {
    if (a._tag === 'Right') {
      value = a.value
    } else return selectPair(a, b)
  } catch (cause) {
    return selectPair(toRejectedLeft(cause), b)
  }
  try {
    if (b._tag === 'Left') return b
    return right([value, b.value])
  } catch (cause) {
    return toRejectedLeft(cause)
  }
}

function selectPair(first: Left<unknown>, second: Either<unknown, unknown>) {
  if (first === second || !isLeft(second)) return first
  const cleanup = retainCleanup(undefined, second)
  return cleanup ? withSuppressed(first, cleanup) : first
}

function finishAll(results: Either<any, any>[]): Either<any, any[]> {
  const values: any[] = results
  let index = 0
  try {
    for (; index < results.length; index++) {
      const result = results[index]!
      if (result._tag === 'Left') return selectFailure(results, index, result)
      values[index] = result.value
    }
    return right(values)
  } catch (cause) {
    return selectFailure(results, index, toRejectedLeft(cause))
  }
}

// Input order selects the primary. Later tasks have already settled, so
// keep their cleanup without taking ownership of their ordinary refusals.
function selectFailure(
  results: Either<any, any>[],
  index: number,
  primary: Left<unknown>,
) {
  let cleanup: RetainedCleanup | undefined
  for (let i = index + 1; i < results.length; i++) {
    const result = results[i]!
    if (result !== primary && isLeft(result))
      cleanup = retainCleanup(cleanup, result)
  }
  return cleanup ? withSuppressed(primary, cleanup) : primary
}

function finishBatchCollection(
  results: Either<any, any>[],
): Collected<Either<unknown, unknown>> {
  const failures: Left<unknown>[] = []
  const values: any[] = results
  let successes = 0

  for (let index = 0; index < results.length; index++) {
    const result = results[index] as Either<any, any>
    try {
      if (result._tag === 'Left') failures.push(result)
      else {
        values[successes] = result.value
        successes++
      }
    } catch (cause) {
      failures.push(toRejectedLeft(cause))
    }
  }

  values.length = successes
  return { failures, values }
}

export { ensure } from './guards.ts'
