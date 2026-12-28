import type { Delegation } from './iteration.ts'

import {
  failureFrom,
  rejected,
  type DelegatedValue,
  type AcquisitionError,
  type InputValue,
  type Rejected,
} from './async.ts'
import { pendingValue } from './delegable-promise.ts'
import { isEither, type Left, type Primitive } from './either.ts'

type Work = (() => unknown) | PromiseLike<unknown>
type Step = IteratorResult<Left<unknown>, unknown>

/**
 * Represent a fallible step. A thunk runs per delegation and an existing
 * promise shares its settled result.
 *
 * @param work - Thunk or promise to observe.
 * @param onReject - Failure mapper for thrown or rejected values.
 *
 * @example
 * ```ts
 * const step = attempt(() => new URL("https://example.org"))
 * ```
 */
class Attempt {
  get _tag() {
    return 'Attempt' as const
  }
  readonly #work: (() => unknown) | Promise<Step>
  readonly #onReject: (cause: unknown) => unknown

  constructor(work: Work, onReject: (cause: unknown) => unknown) {
    this.#onReject = onReject
    this.#work = typeof work === 'function' ? work : this.#settle(work)
  }

  step(): Promise<Step> {
    return typeof this.#work === 'function'
      ? this.#settle(this.#work)
      : this.#work
  }

  async #settle(work: Work): Promise<Step> {
    try {
      let result = await (typeof work === 'function' ? work() : work)
      if (isEither(result)) {
        if (result._tag === 'Left') return { done: false, value: result }
        result = result.value
        const pending = pendingValue(result)
        if (pending) result = await pending
      }
      return { done: true, value: result }
    } catch (cause) {
      return { done: false, value: failureFrom(this.#onReject, cause) }
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<Left<unknown>, unknown> {
    return new AttemptCursor(this)
  }
}

// Each delegation owns one cursor, even when two flows share a step.
/**
 * Track one delegation of an attempt independently of its other callers.
 *
 * @param attempt - Step being delegated.
 *
 * @example
 * ```ts
 * await either(async function* () { return yield* attempt(() => 1) })
 * ```
 */
class AttemptCursor implements AsyncIterator<Left<unknown>, unknown> {
  #attempt: Attempt | undefined

  constructor(attempt: Attempt) {
    this.#attempt = attempt
  }

  next(): Promise<Step> {
    const attempt = this.#attempt
    if (!attempt) return Promise.resolve({ done: true, value: undefined })
    this.#attempt = undefined
    return attempt.step()
  }
}

/**
 * Preserve the literal value returned by a synchronous thunk.
 *
 * @param work - Operation to run each time the step is delegated.
 * @param onReject - Optional mapper for a thrown value.
 *
 * @example
 * ```ts
 * const result = await scoped(async function* () {
 *   return yield* attempt(() => "ready")
 * })
 * // result: Exit<never, "ready">
 * ```
 */
export function attempt<T extends Primitive, const E = never>(
  work: () => T,
  onReject?: (cause: unknown) => E,
): Delegation &
  AsyncIterable<Left<NoInfer<E> | Rejected>, InputValue<NoInfer<T>>>
/**
 * Delegate a fallible operation. A returned Left propagates. A Right delivers
 * its awaited payload. Wrap an outcome in `right` to deliver it as data.
 * A throw or rejection becomes `Rejected` unless mapped. If the mapper
 * itself throws, its cause is kept in `Rejected`.
 *
 * An untyped result such as DOM `response.json()` delivers `unknown`.
 * Validate it before use. If a function can return a live Yeet outcome,
 * declare that outcome so its failures appear in the inferred union.
 *
 * @param work - Thunk run per delegation or an existing promise observed once.
 * @param onReject - Optional mapper for throws and rejections, including rejected Right payloads.
 *
 * @example
 * ```ts
 * const result = await either(async function* () {
 *   return yield* attempt(() => new URL("invalid"), () => ({ _tag: "BadUrl" }))
 * })
 * ```
 */
export function attempt<T, const E = never>(
  work: (() => T) | PromiseLike<T>,
  onReject?: (cause: unknown) => E,
): Delegation &
  AsyncIterable<
    Left<NoInfer<E> | Rejected | AcquisitionError<T>>,
    DelegatedValue<Awaited<T>>
  >
export function attempt(
  work: Work,
  onReject: (cause: unknown) => unknown = rejected,
): Delegation & AsyncIterable<Left<unknown>, unknown> {
  return new Attempt(work, onReject)
}
