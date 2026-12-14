import { type Rejected, rejected, toRejectedLeft } from './async.ts'
import {
  type Either,
  type InferA,
  type InferE,
  type Right,
  left,
  right,
} from './either.ts'

export { either } from './flow.ts'
export { scoped, deadline, retry, type Timeout } from './scope.ts'
export { validate, type Check } from './validation.ts'

/**
 * Runs a generator as a "first success" computation. Yields are tried in
 * order; the first `Right` short-circuits and is returned. If every yielded
 * value fails, returns all errors in order. With no candidates the result is
 * `Left([])`. Only yielded outcomes participate.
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
): Either<(InferE<Eff> | Rejected)[], InferA<Eff>> {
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

    return left(errors ?? [])
  } catch (cause) {
    ;(errors ??= []).push(rejected(cause))
    return left(errors)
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

/** Tuple of success values produced by {@link all}. */
type AllValues<T extends readonly unknown[]> = {
  -readonly [K in keyof T]: AllValue<T[K]>
}

type IsAsyncAllInput<T> = T extends () => infer R
  ? R extends PromiseLike<unknown>
    ? true
    : false
  : T extends PromiseLike<unknown>
    ? true
    : false

type HasAsyncAllInput<T extends readonly unknown[]> = true extends {
  [K in keyof T]: IsAsyncAllInput<T[K]>
}[number]
  ? true
  : false

type CanRejectAllInput<T> = T extends PromiseLike<unknown> | (() => unknown)
  ? true
  : false

type HasRejectableAllInput<T extends readonly unknown[]> = true extends {
  [K in keyof T]: CanRejectAllInput<T[K]>
}[number]
  ? true
  : false

type AllResultError<T extends readonly unknown[]> =
  | AllError<T[number]>
  | (HasRejectableAllInput<T> extends true ? Rejected : never)

/** Return type produced by {@link all}. */
type AllResult<T extends readonly AllInput<any, any>[]> =
  HasAsyncAllInput<T> extends true
    ? Promise<Either<AllResultError<T>, AllValues<T>>>
    : Either<AllResultError<T>, AllValues<T>>

/** Return type produced by {@link collectAll}. */
type CollectAllResult<T extends readonly AllInput<any, any>[]> =
  HasAsyncAllInput<T> extends true
    ? Promise<Collected<AllResultError<T>, AllValue<T[number]>>>
    : Collected<AllResultError<T>, AllValue<T[number]>>

/**
 * Runs `Either` values and `Promise<Either>` values together, returning the
 * first `Left` by input order or all success values as a tuple.
 *
 * Async inputs are observed concurrently with `Promise.all`. Promise rejections
 * and synchronous throws from thunk inputs are captured as `Left<Rejected>`.
 *
 * @param inputs - Eithers, promises of Eithers, or thunks that produce them.
 *
 * @example
 * ```ts
 * const result = await either(async function* () {
 *   const [user, settings] = yield* await all([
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
): AllResult<T> {
  return settleInputs(inputs, finishAll) as AllResult<T>
}

/**
 * Runs `Either` values and `Promise<Either>` values together, partitioning all
 * successes and failures without short-circuiting.
 *
 * Async inputs are observed concurrently with `Promise.all`. Promise rejections
 * and synchronous throws from thunk inputs are captured as `Rejected` errors.
 *
 * @param inputs - Eithers, promises of Eithers, or thunks that produce them.
 */
export function collectAll<const T extends readonly AllInput<any, any>[]>(
  inputs: T,
): CollectAllResult<T> {
  return settleInputs(inputs, finishCollectAll) as CollectAllResult<T>
}

function settleInputs<T>(
  inputs: readonly AllInput<any, any>[],
  finish: (results: Either<any, any>[]) => T,
): T | Promise<T> {
  const results: Either<any, any>[] = []
  let pending: Promise<Either<any, any>>[] | undefined
  let lastPending = -1
  for (let index = 0; index < inputs.length; index++) {
    const input = inputs[index]!
    try {
      const value = typeof input === 'function' ? input() : input
      if (isPromiseLike(value)) {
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
  for (const result of results) {
    if (result._tag === 'Left') return result
  }

  // This buffer belongs to the runner. After every input has succeeded it
  // can carry the unwrapped tuple back to the caller.
  const values: any[] = results
  for (let index = 0; index < results.length; index++) {
    values[index] = (results[index] as Right<any>).value
  }
  return right(values)
}

function finishCollectAll(results: Either<any, any>[]): Collected<any, any> {
  const errors: any[] = []
  const values: any[] = results
  let successes = 0

  for (let index = 0; index < results.length; index++) {
    const result = results[index] as Either<any, any>
    if (result._tag === 'Left') errors.push(result.error)
    else values[successes++] = result.value
  }

  values.length = successes
  return { errors, values }
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { readonly then?: unknown }).then === 'function'
  )
}

export { ensure, ensureNotNull } from './guards.ts'
