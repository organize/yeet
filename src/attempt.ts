import { failureFrom, rejected, type Rejected } from './async.ts'
import { right, type Either, type Left } from './either.ts'

/** A lazy asynchronous step. The optimizer uses the same boundary as yield*. */
class Attempt<E, A> {
  readonly _tag = 'Attempt'
  readonly #work: () => A | PromiseLike<A>
  readonly #onReject: (cause: unknown) => E

  constructor(work: () => A | PromiseLike<A>, onReject: (cause: unknown) => E) {
    this.#work = work
    this.#onReject = onReject
  }

  async #step(): Promise<IteratorResult<Left<E | Rejected>, A>> {
    const work = this.#work
    const onReject = this.#onReject
    try {
      return { done: true, value: await work() }
    } catch (cause) {
      return { done: false, value: failureFrom(onReject, cause) }
    }
  }

  // Lowered flows expect an Either instead of an iterator result.
  async run(): Promise<Either<E | Rejected, A>> {
    const step = await this.#step()
    return step.done ? right(step.value) : step.value
  }

  [Symbol.asyncIterator](): AsyncIterator<Left<E | Rejected>, A> {
    let started = false
    return {
      // oxlint-disable-next-line typescript/promise-function-async
      next: () => {
        if (started)
          return Promise.resolve({ done: true, value: undefined as A })
        started = true
        return this.#step()
      },
    }
  }
}

/**
 * Delegate with yield* in an async generator to unwrap a possibly throwing
 * operation. A throw or rejection becomes Rejected or the mapped domain error.
 * Mapper defects become Rejected. Successful values pass through unchanged.
 */
export function attempt<T>(
  work: () => T,
): AsyncIterable<Left<Rejected>, Awaited<T>>
export function attempt<T, const E>(
  work: () => T,
  onReject: (cause: unknown) => E,
): AsyncIterable<Left<E | Rejected>, Awaited<T>>
export function attempt(
  work: () => unknown,
  onReject: (cause: unknown) => unknown = rejected,
): AsyncIterable<Left<unknown>, unknown> {
  return new Attempt(work, onReject)
}
