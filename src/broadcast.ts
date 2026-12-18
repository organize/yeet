import {
  type Exit,
  type ScopedExit,
  type ScopeSignal,
  type ScopeTask,
  toRejectedLeft,
} from './async.ts'
import {
  type Either,
  type InferA,
  type InferE,
  Left,
  Right,
  right,
} from './either.ts'
import { type OutcomePromise } from './outcome-promise.ts'
import { isCancellation } from './scope-cleanup.ts'
import { StreamCloseFailure } from './stream-close.ts'
import { traceOf, type TraceNode } from './trace-context.ts'

type Consumer<T> = (items: AsyncIterable<T>, child: ScopeSignal) => unknown
type Value<R> = R extends Either<any, any> ? InferA<R> : R

export type Broadcast = <T, const C extends Record<PropertyKey, Consumer<T>>>(
  source: (signal: AbortSignal) => AsyncIterable<T>,
  consumers: C,
  options: { readonly maxLag: number },
) => OutcomePromise<
  ScopedExit<
    InferE<Awaited<ReturnType<C[keyof C]>>>,
    { -readonly [K in keyof C]: Value<Awaited<ReturnType<C[K]>>> }
  >
>

export async function broadcast<T>(
  scope: ScopeSignal,
  source: (signal: AbortSignal) => AsyncIterable<T>,
  consumers: Record<PropertyKey, Consumer<T>>,
  { maxLag }: { maxLag: number },
  trace?: TraceNode,
): Promise<Exit<unknown, Record<PropertyKey, unknown>>> {
  if (!Number.isSafeInteger(maxLag) || maxLag < 1)
    return toRejectedLeft(
      new RangeError('broadcast maxLag must be a positive safe integer'),
    )

  const keys = Reflect.ownKeys(consumers).filter((key) =>
    Object.prototype.propertyIsEnumerable.call(consumers, key),
  )
  const branches = keys.map(() => ({
    active: true,
    head: 0,
    queue: [] as (T | undefined)[],
  }))
  const stopped = new AbortController()
  let active = branches.length
  let full = 0
  let changed: Promise<void> | undefined
  let wake: (() => void) | undefined
  const wait = (resolve: () => void) => {
    wake = resolve
  }
  let ended = false
  function notify() {
    wake?.()
    wake = undefined
    changed = undefined
  }

  const tasks: ScopeTask<any, unknown>[] = keys.map(
    (key, index) => async (child) => {
      const branch = branches[index]!
      function retire() {
        if (!branch.active) return
        branch.active = false
        if (branch.queue.length - branch.head === maxLag) full--
        branch.queue.length = 0
        if (--active === 0)
          stopped.abort(scope.aborted ? scope.reason : child.reason)
        notify()
      }
      async function* read() {
        try {
          while (branch.active) {
            if (branch.queue.length) {
              if (branch.queue.length - branch.head === maxLag) full--
              const item = branch.queue[branch.head] as T
              if (++branch.head === branch.queue.length) {
                if (branch.head === 1) branch.queue.pop()
                else branch.queue.length = 0
                branch.head = 0
              } else if (
                branch.head >= 1024 &&
                branch.head * 2 >= branch.queue.length
              ) {
                // Compact in batches so draining a long backlog costs O(n).
                branch.queue = branch.queue.slice(branch.head)
                branch.head = 0
              } else {
                branch.queue[branch.head - 1] = undefined
              }
              notify()
              yield item
            } else if (ended) return
            else await (changed ??= new Promise<void>(wait))
          }
        } finally {
          retire()
        }
      }
      child.addEventListener('abort', retire, { once: true })
      try {
        const result = await consumers[key]!(read(), child)
        return result instanceof Left || result instanceof Right
          ? result
          : right(result)
      } finally {
        child.removeEventListener('abort', retire)
        retire()
      }
    },
  )

  let iterator: AsyncIterator<T> | undefined
  // The broadcast scope releases the input after the producer and consumers join.
  const ownership = scope.acquire(
    () => stopped,
    async () => {
      stopped.abort()
      if (ended) return
      const closed = await iterator?.return?.()
      if (closed?.value instanceof StreamCloseFailure)
        return Promise.reject(closed.value.error.cause)
    },
  )
  const acquired = await ownership.next()
  if (!acquired.done) return acquired.value

  tasks.push(async (child) => {
    const signal = AbortSignal.any([child, stopped.signal])
    if (trace) traceOf(child)?.bind(signal)
    signal.addEventListener('abort', notify, { once: true })
    try {
      while (!signal.aborted) {
        if (!active) break
        if (full) {
          await (changed ??= new Promise<void>(wait))
          continue
        }
        iterator ??= source(signal)[Symbol.asyncIterator]()
        const step = await iterator.next()
        if (step.done) {
          ended = true
          notify()
          break
        }
        for (const branch of branches) {
          if (!branch.active) continue
          branch.queue.push(step.value)
          if (branch.queue.length - branch.head === maxLag) full++
        }
        notify()
      }
      return right(undefined)
    } catch (cause) {
      if (signal.aborted && isCancellation(cause, signal.reason))
        return right(undefined)
      return toRejectedLeft(cause)
    } finally {
      signal.removeEventListener('abort', notify)
    }
  })

  trace?.broadcast(keys, branches, maxLag, () => full > 0)
  const outcome = await scope.forkAll(tasks)
  if (outcome._tag === 'Left') return outcome
  return right(
    Object.fromEntries(keys.map((key, index) => [key, outcome.value[index]])),
  )
}
