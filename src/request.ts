import type { Left } from './either.ts'

import {
  type StartDependent,
  type ScopeTask,
  type Rejected,
  toRejectedLeft,
} from './async.ts'

export type Result = IteratorResult<Left<unknown>, unknown>

// Keep the ability to authorize a reply off the cursor and its constructor.
// Only the two internal drivers import this binding.
export let reply: (
  request: Suspension,
  result: IteratorReturnResult<unknown>,
) => IteratorReturnResult<unknown>

// Only the runner can provide an owner. The first pull suspends the
// caller. On success the runner sends back the completed iterator result,
// keeping a handle (even a Left-shaped one) distinct from a failed open.
export abstract class Suspension {
  // Reuse the runner's existing result as a one-shot reply. A legitimate
  // undefined handle still has a result, and another request cannot use it.
  #state:
    | 'ready'
    | 'waiting'
    | 'claimed'
    | 'closed'
    | IteratorReturnResult<unknown> = 'ready'

  static {
    reply = (request, result) => {
      // A caller can close a captured cursor during the opening. Leave it
      // closed so the generator rejects at yield* and runs its finally.
      if (request.#state === 'claimed') request.#state = result
      return result
    }
  }

  // Claim before calling user code. The same yielded instruction can be
  // forwarded to a second scope while its original factory is suspended.
  static claim(item: object): boolean {
    if (!(#state in item) || item.#state !== 'waiting') return false
    item.#state = 'claimed'
    return true
  }

  // Private membership never reads a user's _tag or invokes a proxy trap.
  // An unstarted acquisition may itself be published as ordinary data.
  static checkItem(item: unknown): void {
    if (
      typeof item === 'object' &&
      item !== null &&
      #state in item &&
      item.#state !== 'ready' &&
      item.#state !== 'closed'
    )
      throw missingOwner()
  }

  // A layered reader can encounter the same defect again after an inner
  // reader added cleanup errors. Never classify arbitrary user TypeErrors.
  static isMisuse(cause: unknown): boolean {
    return (
      typeof cause === 'object' &&
      cause !== null &&
      misuses?.has(cause) === true
    )
  }

  static suppress(cause: unknown, cleanup: unknown): SuppressedError {
    return mark(new SuppressedError(cleanup, cause))
  }

  // The request itself doubles as the first iterator result.
  get done(): false {
    return false
  }
  get value(): this {
    return this
  }

  protected get ready(): boolean {
    return this.#state === 'ready'
  }

  protected close(): void {
    this.#state = 'closed'
  }

  protected pull(
    result: unknown,
    empty: boolean,
  ): IteratorResult<this, unknown> {
    const state = this.#state
    if (state === 'ready') {
      this.#state = 'waiting'
      return this
    }
    // A bare next() after return() is inert. Native yield* always supplies
    // an argument, even undefined. An alias closing this cursor must never
    // turn the suspended expression into a successful undefined handle.
    if (state === 'closed' && empty) return { done: true, value: undefined }
    if (typeof state !== 'object' || state !== result) throw missingOwner()
    this.#state = 'closed'
    return state
  }
}

export abstract class Request extends Suspension {
  get _tag(): 'Owned' {
    return 'Owned'
  }

  [Symbol.asyncIterator](): this | AsyncGenerator<Left<Rejected>, never> {
    return this.ready ? this : exhausted()
  }

  async next(result?: unknown): Promise<IteratorResult<Request, unknown>> {
    return this.pull(result, arguments.length === 0)
  }

  return(value?: unknown): Promise<IteratorReturnResult<unknown>> {
    this.close()
    return Promise.resolve({ done: true, value })
  }

  throw(cause?: unknown): Promise<never> {
    this.close()
    return Promise.reject(cause)
  }
}

// Allocate only on invalid programs and never retain the error or its cause.
let misuses: WeakSet<object> | undefined
function mark<T extends Error>(error: T): T {
  ;(misuses ??= new WeakSet()).add(error)
  return error
}
function missingOwner() {
  return mark(
    new TypeError('Delegate resources, acquire and spawn inside a scope'),
  )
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
export const spawn: StartDependent = spawnTask as StartDependent
