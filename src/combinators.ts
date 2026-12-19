import {
  type AllFailed,
  type Rejected,
  rejected,
  toRejectedLeft,
} from './async.ts'
import {
  type Either,
  isEither,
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

export { either } from './flow.ts'
export { scoped } from './scope.ts'
export { deadline, retry, type Timeout } from './scope-bounds.ts'
export { validate, type Check, type ChecksFailed } from './validation.ts'

/**
 * Runs a generator as a "first success" computation. Yields are tried in
 * order; the first `Right` short-circuits and is returned. If every yielded
 * value fails, returns all errors in order. With no candidates the result is
 * `Left<AllFailed<[]>>`. Only yielded outcomes participate.
 *
 * @param fn - A zero-argument function that returns a generator of `Either` values.
 *
 * @example
 * ```ts
 * const result = firstOf(function* () {
 *   yield fetchFromCache()   // Left → continue
 *   yield fetchFromDb()      // Left → continue
 *   yield fetchFromApi()     // Right → return immediately
 * })
 * ```
 */
export function firstOf<Eff extends Either<any, any>>(
  fn: () => Generator<Eff, void>,
): Either<AllFailed<(InferE<Eff> | Rejected)[]>, InferA<Eff>> {
  let errors: (InferE<Eff> | Rejected)[] | undefined
  try {
    const gen = fn()
    let next = gen.next()

    while (!next.done) {
      const eff = next.value
      if (eff._tag === 'Right') {
        gen.return(undefined)
        return right(eff.value)
      }
      ;(errors ??= []).push(eff.error)
      next = gen.next()
    }

    return left({ _tag: 'AllFailed', errors: errors ?? [] })
  } catch (cause) {
    ;(errors ??= []).push(rejected(cause))
    return left({ _tag: 'AllFailed', errors })
  }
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
 * Runs a generator as a collection computation. Every `Either` is yielded and
 * partitioned. `Left` values go into `errors`, `Right` values into `values`.
 * Never short-circuits; always returns a {@link Collected} result.
 *
 * @param fn - A zero-argument function that returns a `void`-returning generator.
 *
 * @example
 * ```ts
 * const { errors, values } = collect(function* () {
 *   for (const item of items) yield validate(item)
 * })
 * ```
 */
export function collect<Eff extends Either<any, any>>(
  fn: () => Generator<Eff, void>,
): Collected<InferE<Eff> | Rejected, InferA<Eff>> {
  const errors: (InferE<Eff> | Rejected)[] = []
  const values: InferA<Eff>[] = []
  try {
    const gen = fn()
    let next = gen.next()

    while (!next.done) {
      const eff = next.value
      if (eff._tag === 'Left') errors.push(eff.error)
      else values.push(eff.value)
      next = gen.next()
    }
  } catch (cause) {
    errors.push(rejected(cause))
  }
  return { errors, values }
}

/**
 * A value or thunk accepted by {@link all} and {@link collectAll}.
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
 * Runs `Either` values and `Promise<Either>` values together, returning the
 * first `Left` by input order or all success values as a tuple or record.
 *
 * Async inputs are observed concurrently with `Promise.all`. Promise rejections
 * and defects reading inputs or invoking thunks become `Left<Rejected>`.
 *
 * @param inputs - Eithers, promises of Eithers, or thunks that produce them.
 *
 * @example
 * ```ts
 * const result = await either(async function* () {
 *   const [user, settings] = yield* all([
 *     fetchUser(id),
 *     fetchSettings(id),
 *   ])
 *
 *   return { user, settings }
 * })
 * ```
 */
export function all<const T extends readonly AllInput<any, any>[]>(
  inputs: T,
): Settled<T, Either<AllError<T[number]> | Rejected, AllValues<T>>>
export function all<
  const T extends object & { [K in keyof T]: AllInput<any, any> },
>(
  inputs: NamedInputs<T>,
): Settled<T, Either<AllError<NamedMember<T>> | Rejected, AllValues<T>>>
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

/**
 * Runs `Either` values and `Promise<Either>` values together, partitioning all
 * successes and failures without short-circuiting.
 *
 * Async inputs are observed concurrently with `Promise.all`. Promise rejections
 * and defects reading inputs or invoking thunks contribute `Rejected` entries.
 *
 * @param inputs - Eithers, promises of Eithers, or thunks that produce them.
 */
export function collectAll<const T extends readonly AllInput<any, any>[]>(
  inputs: T,
): Settled<T, Collected<AllError<T[number]> | Rejected, AllValue<T[number]>>>
export function collectAll(inputs: readonly AllInput<any, any>[]): unknown {
  return settleInputs(inputs, finishCollectAll)
}

function batchResult<T extends Either<unknown, unknown>>(
  result: T | Promise<T>,
): T | OutcomePromise<T> {
  return result instanceof Promise ? delegable(result) : result
}

function settleInputs<T>(
  inputs:
    | readonly AllInput<any, any>[]
    | Record<PropertyKey, AllInput<any, any>>,
  finish: (results: Either<any, any>[]) => T,
  keys?: readonly PropertyKey[],
): T | Promise<T> {
  const results: Either<any, any>[] = []
  let pending: Promise<Either<any, any>>[] | undefined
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

function finishAll(results: Either<any, any>[]): Either<any, any[]> {
  // Read each branch and payload in input order, including accessor defects.
  const values: any[] = results
  try {
    for (let index = 0; index < results.length; index++) {
      const result = results[index]!
      if (result._tag === 'Left') return result
      values[index] = result.value
    }
    return right(values)
  } catch (cause) {
    return toRejectedLeft(cause)
  }
}

function finishCollectAll(results: Either<any, any>[]): Collected<any, any> {
  const errors: any[] = []
  const values: any[] = results
  let successes = 0

  for (let index = 0; index < results.length; index++) {
    const result = results[index] as Either<any, any>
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
