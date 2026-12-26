import type { SyncSequence } from './iteration.ts'

import {
  type AllFailed,
  type Rejected,
  type Suppressed,
  rejected,
  toRejectedLeft,
} from './async.ts'
import {
  type Either,
  type Outcome,
  type CleanupOf,
  type Forwarded,
  type Left,
  type Right,
  isOutcome,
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
import { delegable, type OutcomePromise } from './outcome-promise.ts'
import {
  cleanupFailuresFromOutcome,
  leftFromCleanupFailures,
  recordReleaseOutcome,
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
function scan<E, A>(
  source: Outcomes<Outcome<E, A>>,
  errors: (E | Rejected)[],
  destination: A[] | ((failure: Left<E>) => void),
): Right<A> | undefined {
  try {
    const items = typeof source === 'function' ? source() : source
    const iterator = items[Symbol.iterator]()
    for (;;) {
      const step = iterator.next()
      if (step.done) return
      let winner: Right<A> | undefined
      try {
        const outcome = step.value
        if (outcome._tag === 'Left') {
          errors.push(outcome.error)
          if (typeof destination === 'function') destination(outcome)
          continue
        }
        if (typeof destination !== 'function') {
          destination.push(outcome.value)
          continue
        }
        winner = right(outcome.value)
      } catch (cause) {
        errors.push(rejected(cause))
      }
      // A winner or an unreadable outcome ends iteration. A generator
      // can suspend while closing. Never treat cleanup yields as items.
      let closed = iterator.return?.()
      while (closed?.done === false) closed = iterator.return?.()
      return winner
    }
  } catch (cause) {
    errors.push(rejected(cause))
    return
  }
}

// A fresh Left may still contain an explicit Suppressed envelope, even
// when its payload has been widened to an object or unknown.
type PossibleCleanup<T, E = InferE<T>> =
  | Exclude<T, Either<unknown, unknown>>
  | (unknown extends E ? unknown : E extends object ? E & Suppressed : never)

type SearchResult<T, E = AllFailed<(InferE<T> | Rejected)[]>> = [
  PossibleCleanup<T>,
] extends [never]
  ? Either<E, InferA<T>>
  : Outcome<E | Rejected | Suppressed<Rejected, Rejected>, InferA<T>>

/**
 * Pull synchronous outcomes until the first Right. Exhaustion produces
 * AllFailed with errors in encounter order. An empty source has no errors.
 * A win ends the search, but earlier failed releases still escape as
 * Rejected failures. Exhaustion keeps their provenance on AllFailed.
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
export function firstOf<Eff extends Outcome<any, any>>(
  source: Outcomes<Eff>,
): SearchResult<Eff>
export function firstOf(
  source: Outcomes<Outcome<unknown, unknown>>,
): Outcome<unknown, unknown> {
  const errors: unknown[] = []
  let seen: Set<Left<unknown>> | undefined
  let cleanup: Rejected[] | undefined
  const winner = scan(source, errors, (failure) => {
    if (seen?.has(failure)) return
    const releases = cleanupFailuresFromOutcome(failure, 'batch')
    if (!releases.length) return
    // Repeated candidates keep their slots in AllFailed but owe one release.
    ;(seen ??= new Set()).add(failure)
    cleanup ??= []
    for (const release of releases) cleanup.push(release)
  })
  if (winner && !cleanup) return winner
  const failure = winner
    ? leftFromCleanupFailures(cleanup!)!
    : left({ _tag: 'AllFailed', errors })
  if (cleanup) recordReleaseOutcome(failure, cleanup)
  return failure
}

/**
 * The result of a {@link collect} computation, partitioned into errors and
 * success values.
 *
 * @typeParam E - The error type.
 * @typeParam A - The success type.
 */
export type Collected<E, A> = { errors: E[]; values: A[] }

/**
 * Partition a batch into `values` and `errors` in input order. Pending inputs
 * are observed concurrently. Throws and rejections join the errors as `Rejected`.
 *
 * @param inputs - Outcomes, promises of outcomes or thunks producing either.
 *
 * @example
 * ```ts
 * const { values, errors } = await collect([right(1), () => left("missing")])
 * ```
 */
export function collect<const T extends readonly AllInput<any, any>[]>(
  inputs: T,
): Settled<T, Collected<AllError<T[number]> | Rejected, AllValue<T[number]>>>
/**
 * Partition synchronous outcomes in one pass, retaining order in each list.
 * A producer defect ends the sequence and leaves earlier results intact.
 *
 * @param source - Synchronous iterable of outcomes or generator factory.
 *
 * @example
 * ```ts
 * const items = new Set([right(1), left("missing")])
 * const { values, errors } = collect(items)
 * ```
 */
export function collect<Eff extends Outcome<any, any>>(
  source: Outcomes<Eff>,
): Collected<InferE<Eff> | Rejected, InferA<Eff>>
export function collect(
  source: Outcomes<Outcome<unknown, unknown>> | AllInput[],
): unknown {
  try {
    if (Array.isArray(source))
      return settleInputs(source, finishBatchCollection)
  } catch (cause) {
    // Even Array.isArray can throw for a revoked proxy.
    return { errors: [rejected(cause)], values: [] }
  }
  const errors: unknown[] = []
  const values: unknown[] = []
  scan(source, errors, values)
  return { errors, values }
}

/**
 * A value or thunk accepted by {@link all} and {@link collect}.
 *
 * Promise rejections, rejected thenables, and synchronous throws from thunks
 * are captured as `Left<Rejected>`.
 */
export type AllInput<E = unknown, A = unknown> =
  | Outcome<E, A>
  | PromiseLike<Outcome<E, A>>
  | (() => Outcome<E, A> | PromiseLike<Outcome<E, A>>)

type AwaitedAllInput<T> = T extends () => infer R ? Awaited<R> : Awaited<T>

/** Extracts the error type from an {@link AllInput}. */
type AllError<T> = InferE<AwaitedAllInput<T>>

// A settled release can be narrowed to the very same Left<E> as a body
// refusal. Its origin lives on the outcome, not in the domain tag.
type Primary<E> = E extends Suppressed<infer P> ? P : E
type Secondary<E> = E extends Suppressed<unknown, infer S> ? S : never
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
type BatchCleanup<T> = CleanupOf<AwaitedAllInput<BatchMember<T>>>

type BatchError<T, E = AllError<BatchMember<T>>> =
  | E
  | Rejected
  | ([PossibleCleanup<AwaitedAllInput<LaterInput<T>>>] extends [never]
      ? never
      : Suppressed<Primary<E> | Rejected, Secondary<E> | Rejected>)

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

type AsyncResult<R> = [R] extends [Outcome<unknown, unknown>]
  ? OutcomePromise<R>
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
): Settled<T, Forwarded<BatchError<T>, AllValues<T>, BatchCleanup<T>>>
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
>(
  inputs: NamedInputs<T>,
): Settled<T, Forwarded<BatchError<T>, AllValues<T>, BatchCleanup<T>>>
export function all(
  inputs:
    | readonly AllInput<any, any>[]
    | Record<PropertyKey, AllInput<any, any>>,
): unknown {
  try {
    if (Array.isArray(inputs))
      return batchResult(settleInputs(inputs, finishAll))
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
  } catch (cause) {
    return toRejectedLeft(cause)
  }
}

function batchResult<T extends Outcome<unknown, unknown>>(
  result: T | Promise<T>,
): T | OutcomePromise<T> {
  return result instanceof Promise ? delegable(result) : result
}

function settleInputs<T>(
  inputs:
    | readonly AllInput<any, any>[]
    | Record<PropertyKey, AllInput<any, any>>,
  finish: (results: Outcome<any, any>[]) => T,
  keys?: readonly PropertyKey[],
): T | Promise<T> {
  const results: Outcome<any, any>[] = []
  let pending: Promise<Outcome<any, any>>[] | undefined
  let lastPending = -1
  let length: number
  try {
    length = keys ? keys.length : (inputs as readonly AllInput[]).length
  } catch (cause) {
    return finish([toRejectedLeft(cause)])
  }
  for (let index = 0; index < length; index++) {
    try {
      const input = (inputs as Record<PropertyKey, AllInput<any, any>>)[
        keys?.[index] ?? index
      ]!
      const value = typeof input === 'function' ? input() : input
      if (!isOutcome(value)) {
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

function finishAll(results: Outcome<any, any>[]): Outcome<any, any[]> {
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
  results: Outcome<any, any>[],
  index: number,
  primary: Left<unknown>,
) {
  let seen: Set<Left<unknown>> | undefined
  let failures: Rejected[] | undefined
  for (let i = index + 1; i < results.length; i++) {
    const result = results[i]!
    if (result === primary || !isLeft(result) || seen?.has(result)) continue
    const cleanup = cleanupFailuresFromOutcome(result, 'batch')
    if (!cleanup.length) continue
    // Multiple joins of the same handle deliver the same exit.
    if (i + 1 < results.length) (seen ??= new Set()).add(result)
    failures ??= []
    for (const error of cleanup) failures.push(error)
  }
  return failures ? withSuppressed(primary, failures) : primary
}

function finishBatchCollection(
  results: Outcome<any, any>[],
): Collected<any, any> {
  const errors: any[] = []
  const values: any[] = results
  let successes = 0

  for (let index = 0; index < results.length; index++) {
    const result = results[index] as Outcome<any, any>
    try {
      if (result._tag === 'Left') errors.push(result.error)
      else {
        values[successes] = result.value
        successes++
      }
    } catch (cause) {
      errors.push(rejected(cause))
    }
  }

  values.length = successes
  return { errors, values }
}

export { ensure } from './guards.ts'
