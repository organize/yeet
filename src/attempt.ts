import {
  failureFrom,
  rejected,
  type OutcomeValue,
  type Rejected,
} from './async.ts'
import {
  isEither,
  type InferE,
  right,
  type Either,
  type Left,
} from './either.ts'

/** A lazy asynchronous step. The optimizer uses the same boundary as yield*. */
class Attempt {
  readonly _tag = 'Attempt'
  readonly #work: () => unknown
  readonly #onReject: (cause: unknown) => unknown

  constructor(work: () => unknown, onReject: (cause: unknown) => unknown) {
    this.#work = work
    this.#onReject = onReject
  }

  async #step(): Promise<IteratorResult<Left<unknown>, unknown>> {
    const work = this.#work
    const onReject = this.#onReject
    try {
      const result = await work()
      if (isEither(result)) {
        if (result._tag === 'Left') return { done: false, value: result }
        return { done: true, value: result.value }
      }
      return { done: true, value: result }
    } catch (cause) {
      return { done: false, value: failureFrom(onReject, cause) }
    }
  }

  // Lowered flows expect an Either instead of an iterator result.
  async run(): Promise<Either<unknown, unknown>> {
    const step = await this.#step()
    return step.done ? right(step.value) : step.value
  }

  [Symbol.asyncIterator](): AsyncIterator<Left<unknown>, unknown> {
    let started = false
    return {
      // oxlint-disable-next-line typescript/promise-function-async
      next: () => {
        if (started) return Promise.resolve({ done: true, value: undefined })
        started = true
        return this.#step()
      },
    }
  }
}

/**
 * Delegate with yield* in an async generator to unwrap a possibly throwing
 * operation. A throw or rejection becomes Rejected or the mapped domain error.
 * Mapper defects become Rejected. A returned Left propagates without invoking
 * the mapper. A returned Right yields its payload. Use right(outcome) to
 * pass an outcome to the caller as data.
 */
export function attempt<T>(
  work: () => T,
): AsyncIterable<Left<Rejected | InferE<Awaited<T>>>, OutcomeValue<Awaited<T>>>
export function attempt<T, const E>(
  work: () => T,
  onReject: (cause: unknown) => E,
): AsyncIterable<
  Left<E | Rejected | InferE<Awaited<T>>>,
  OutcomeValue<Awaited<T>>
>
export function attempt(
  work: () => unknown,
  onReject: (cause: unknown) => unknown = rejected,
): AsyncIterable<Left<unknown>, unknown> {
  return new Attempt(work, onReject)
}
