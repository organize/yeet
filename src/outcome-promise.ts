import type { CleanupOf, Outcome, InferA, InferE, Left } from './either.ts'
import type { Delegation } from './iteration.ts'

/**
 * A native promise of an outcome. Await it to inspect both branches locally
 * or delegate it inside an async generator to propagate failure.
 *
 * @typeParam T - Outcome observed by awaiting the promise.
 *
 * @example
 * ```ts
 * const pending = capture(Promise.resolve(42))
 * const result = await pending
 * const doubled = await either(async function* () { return (yield* pending) * 2 })
 * ```
 */
export type OutcomePromise<T extends Outcome<unknown, unknown>> = Promise<T> &
  Delegation &
  AsyncIterable<Left<InferE<T>, CleanupOf<T>>, Awaited<InferA<T>>>

// Only pulling the cursor transfers cleanup responsibility to the reader.
type Pending<E, A> = Promise<Outcome<E, A>> | { take(): Promise<Outcome<E, A>> }

// Match the suspension points of yield* await outcome.
// Async-from-sync awaits both the yielded Left and the iterator return.
// A shared promise needs a fresh cursor for every consumer.
/**
 * Track a single delegation of a promise. Each caller has its own cursor.
 *
 * @param pending - Outcome promise being delegated.
 *
 * @example
 * ```ts
 * const pending = capture(Promise.resolve(1))
 * await either(async function* () { return yield* pending })
 * ```
 */
export class Cursor<E, A> {
  #pending: Pending<E, A> | undefined
  constructor(pending: Pending<E, A>) {
    this.#pending = pending
  }
  async return(
    value?: Awaited<A> | PromiseLike<Awaited<A>>,
  ): Promise<IteratorReturnResult<Awaited<A>>> {
    this.#pending = undefined
    return { done: true, value: (await value) as Awaited<A> }
  }
  async next(): Promise<IteratorResult<Left<E>, Awaited<A>>> {
    const pending = this.#pending
    if (!pending) return { done: true, value: undefined as never }
    this.#pending = undefined
    const outcome = await (pending instanceof Promise
      ? pending
      : pending.take())
    if (outcome._tag === 'Left') {
      await Promise.resolve()
      return { done: false, value: outcome }
    }
    return { done: true, value: await outcome.value }
  }
}

function cursor<E, A>(this: Promise<Outcome<E, A>>) {
  return new Cursor(this)
}

// Inherit the native constructor, species and then. Only promises created
// by Yeet get this prototype. Chaining produces ordinary native promises.
const prototype: object = Object.freeze(
  Object.create(Promise.prototype, {
    [Symbol.asyncIterator]: { value: cursor },
  }) as object,
)

// A subclass or custom species can return a borrowed object from then().
function nativePromise(value: object): value is Promise<unknown> {
  const parent: unknown = Object.getPrototypeOf(value)
  return (
    (parent === Promise.prototype || parent === prototype) &&
    !Object.hasOwn(value, 'constructor')
  )
}

// Keep ordinary payloads in the caller's frame. Inspect a foreign then
// getter once, then invoke it with its receiver in a promise job.
export function pendingValue(value: unknown): Promise<unknown> | undefined {
  if (
    value === null ||
    (typeof value !== 'object' && typeof value !== 'function')
  )
    return
  const then = (value as { readonly then?: unknown }).then
  if (typeof then !== 'function') return
  if (then === Promise.prototype.then && nativePromise(value)) return value
  return assimilate(value, then)
}

function assimilate(value: object, then: Function): Promise<unknown> {
  const { promise, resolve, reject } = Promise.withResolvers<unknown>()
  queueMicrotask(() => {
    try {
      Reflect.apply(then, value, [resolve, reject])
    } catch (cause) {
      reject(cause)
    }
  })
  return promise
}

export function delegable<T extends Outcome<unknown, unknown>>(
  owned: Promise<T>,
): OutcomePromise<T> {
  Object.setPrototypeOf(owned, prototype)
  return owned as OutcomePromise<T>
}

// Keep the optimizer hook on the exported function. A standalone top-level
// mutation would make bundlers retain the runner even when nobody imports it.
// Only pass a local function and export the return value of the pure call.
export function withObserver<F extends object>(
  runner: F,
  observe: (...args: never[]) => unknown,
): F {
  return Object.defineProperty(runner, '_observe', { value: observe })
}
