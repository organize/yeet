import type { Left } from './either.ts'

import {
  type ScopeSignal,
  type ScopeTask,
  type Rejected,
  toRejectedLeft,
} from './async.ts'

export type Result = IteratorResult<Left<unknown>, unknown>

// Only the runner can provide an owner. The first pull suspends the
// caller. On success the runner sends back the completed iterator result,
// keeping a handle (even a Left-shaped one) distinct from a failed open.
export abstract class Request {
  #ready = true

  // The request itself doubles as the first iterator result.
  get _tag(): 'Owned' {
    return 'Owned'
  }
  get done(): false {
    return false
  }
  get value(): this {
    return this
  }

  [Symbol.asyncIterator](): this | AsyncGenerator<Left<Rejected>, never> {
    return this.#ready ? this : exhausted()
  }

  next(
    result?: IteratorReturnResult<unknown>,
  ): Promise<IteratorResult<Request, unknown>> {
    if (!this.#ready)
      return Promise.resolve(result ?? { done: true, value: undefined })
    this.#ready = false
    return Promise.resolve(this)
  }

  return(value?: unknown): Promise<IteratorReturnResult<unknown>> {
    this.#ready = false
    return Promise.resolve({ done: true, value })
  }

  throw(cause?: unknown): Promise<never> {
    this.#ready = false
    return Promise.reject(cause)
  }
}

// A second yield* must never deliver undefined as a successfully opened
// handle. Keep the error on the same channel as any failed opening.
async function* exhausted(): AsyncGenerator<Left<Rejected>, never> {
  return yield* toRejectedLeft(
    new TypeError('This scope request was already consumed'),
  )
}

export class Spawn extends Request {
  readonly task: ScopeTask<any, any>
  constructor(task: ScopeTask<any, any>) {
    super()
    this.task = task
  }
}

function spawnTask(task: ScopeTask<any, any>): Request {
  return new Spawn(task)
}

/** Start a dependent child in the scope that delegates this step.
 * A failure interrupts that scope even if nobody joins the handle.
 * Delegate the request once. Keep the handle to join the same task again.
 *
 * @param task - Work to run in the new child scope.
 * @example
 * ```ts
 * await scoped(async function* () {
 *   const job = yield* spawn(() => right(42))
 *   return yield* job.join()
 * })
 * ```
 */
export const spawn: ScopeSignal['spawn'] = spawnTask as ScopeSignal['spawn']
