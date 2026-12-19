import type { Delegation } from './iteration.ts'

import {
  failureFrom,
  rejected,
  type DelegatedValue,
  type DirectError,
  type Rejected,
} from './async.ts'
import { isEither, right, type Either, type Left } from './either.ts'
import { pendingValue } from './outcome-promise.ts'

type Work = (() => unknown) | PromiseLike<unknown>
type Step = IteratorResult<Left<unknown>, unknown>

/** A thunk runs per delegation. An eager operation shares one settled step. */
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

  // oxlint-disable-next-line typescript/promise-function-async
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

  // Compatibility with previously lowered flows that call run() for aliases.
  async run(): Promise<Either<unknown, unknown>> {
    const step = await this.step()
    return step.done ? right(step.value) : step.value
  }

  [Symbol.asyncIterator](): AsyncIterator<Left<unknown>, unknown> {
    return new AttemptCursor(this)
  }
}

// Each delegation owns one cursor, even when two flows share a step.
class AttemptCursor implements AsyncIterator<Left<unknown>, unknown> {
  #attempt: Attempt | undefined

  constructor(attempt: Attempt) {
    this.#attempt = attempt
  }

  // oxlint-disable-next-line typescript/promise-function-async
  next(): Promise<Step> {
    const attempt = this.#attempt
    if (!attempt) return Promise.resolve({ done: true, value: undefined })
    this.#attempt = undefined
    return attempt.step()
  }
}

/**
 * Delegate with yield* in an async generator to unwrap a possibly throwing
 * operation. A throw or rejection becomes Rejected or the mapped domain error.
 * Mapper defects become Rejected. A returned Left propagates without invoking
 * the mapper. A returned Right delivers its awaited payload. A rejected
 * payload goes through the same mapper. Use right(outcome) to
 * pass an outcome to the caller as data.
 *
 * A thunk runs once per delegation. An existing promise is observed
 * immediately and shares one outcome across delegations. Use a thunk
 * when starting the operation itself can throw.
 */
export function attempt<T>(
  work: (() => T) | PromiseLike<T>,
): Delegation &
  AsyncIterable<
    Left<Rejected | DirectError<Awaited<T>>>,
    DelegatedValue<Awaited<T>>
  >
export function attempt<T, const E>(
  work: (() => T) | PromiseLike<T>,
  onReject: (cause: unknown) => E,
): Delegation &
  AsyncIterable<
    Left<E | Rejected | DirectError<Awaited<T>>>,
    DelegatedValue<Awaited<T>>
  >
export function attempt(
  work: Work,
  onReject: (cause: unknown) => unknown = rejected,
): Delegation & AsyncIterable<Left<unknown>, unknown> {
  return new Attempt(work, onReject)
}
