import type { AsyncSequence, TaskReturn, ScopedStep } from './iteration.ts'

import {
  type Exit,
  type ScopedExit,
  type ScopeSignal,
  type ScopeTask,
  type TaskErrors,
  type TaskValue,
  toRejectedLeft,
} from './async.ts'
import { type Either, type InferA, Left, Right, right } from './either.ts'
import { inputKeys, namedValues, type NamedMember } from './named-inputs.ts'
import { type OutcomePromise } from './outcome-promise.ts'
import { isCancellation } from './scope-cleanup.ts'
import { drainSource, StreamCloseFailure } from './stream-close.ts'
import { traceOf, type TraceNode } from './trace-context.ts'

type Consumer<T> = (items: AsyncIterable<T>, child: ScopeSignal) => unknown
type Value<R> = R extends AsyncGenerator
  ? TaskValue<R>
  : R extends Either<any, any>
    ? InferA<R>
    : R

// Infer each callback first so the check preserves contextual parameter types.
// Ordinary values are data. A generator is a task and must yield outcomes.
type ValidConsumer<F extends Consumer<any>> =
  Exclude<
    Extract<Awaited<ReturnType<F>>, AsyncGenerator>,
    AsyncGenerator<ScopedStep>
  > extends never
    ? TaskReturn<ReturnType<F>>
    : never

export type Broadcast = <T, const C extends Record<PropertyKey, Consumer<T>>>(
  source: (signal: AbortSignal) => AsyncSequence<T>,
  consumers: C & { [K in keyof C]: ValidConsumer<NoInfer<C[K]>> },
  options: { readonly maxLag: number },
) => OutcomePromise<
  ScopedExit<
    TaskErrors<ReturnType<NamedMember<C>>>,
    { -readonly [K in keyof C]: Value<Awaited<ReturnType<NonNullable<C[K]>>>> }
  >
>

export async function broadcast<T>(
  scope: ScopeSignal,
  source: (signal: AbortSignal) => AsyncSequence<T>,
  consumers: Record<PropertyKey, Consumer<T>>,
  { maxLag }: { maxLag: number },
  trace?: TraceNode,
): Promise<Exit<unknown, Record<PropertyKey, unknown>>> {
  if (!Number.isSafeInteger(maxLag) || maxLag < 1)
    return toRejectedLeft(
      new RangeError('broadcast maxLag must be a positive safe integer'),
    )

  const keys = inputKeys(consumers)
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
  let cancelled = false
  const running = () => active > 0 && !cancelled
  function onAbort() {
    cancelled = true
    notify()
  }
  function notify() {
    wake?.()
    wake = undefined
    changed = undefined
  }

  // Reserve the last slot for the producer alongside its consumers.
  // oxlint-disable-next-line unicorn/no-new-array -- allocate the final length once.
  const tasks = new Array<ScopeTask<any, unknown>>(keys.length + 1)
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!
    const branch = branches[index]!
    tasks[index] = async (child) => {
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
      let delegated = false
      try {
        const result = await consumers[key]!(read(), child)
        // Drive the consumer inside its existing forkAll child. Keep the
        // branch registered through its last yield and finally block.
        if (
          result &&
          typeof result === 'object' &&
          Symbol.asyncIterator in result &&
          'next' in result &&
          typeof result.next === 'function' &&
          'return' in result &&
          typeof result.return === 'function' &&
          'throw' in result &&
          typeof result.throw === 'function'
        ) {
          delegated = true
          return drive(
            result as AsyncGenerator<ScopedStep, unknown, unknown>,
            child,
            retire,
          )
        }
        return result instanceof Left || result instanceof Right
          ? result
          : right(result)
      } finally {
        if (!delegated) {
          child.removeEventListener('abort', retire)
          retire()
        }
      }
    }
  }

  let iterator: AsyncIterator<T> | undefined
  // The broadcast scope releases the input after the producer and consumers join.
  const ownership = scope.acquire(
    () => stopped,
    async () => {
      stopped.abort()
      if (ended) return
      let closed = await iterator?.return?.()
      if (closed && !closed.done) closed = await drainSource(iterator!)
      if (closed?.value instanceof StreamCloseFailure)
        return Promise.reject(closed.value.error.cause)
    },
  )
  const acquired = await ownership[Symbol.asyncIterator]().next()
  // This internal acquisition has void cleanup. Keep the original failure.
  if (!acquired.done) return acquired.value as Left<unknown, any>

  tasks[keys.length] = async (child) => {
    const signal = AbortSignal.any([child, stopped.signal])
    if (trace) traceOf(child)?.bind(signal)
    if (!active || signal.aborted) return right(undefined)
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      // Publish the iterator for cleanup even when opening it aborts us.
      iterator = source(signal)[Symbol.asyncIterator]()
      while (running()) {
        if (full) {
          await (changed ??= new Promise<void>(wait))
          continue
        }
        const step = await iterator.next()
        if (!running()) break
        if (step.done) {
          ended = true
          notify()
          break
        }
        // Iterator results may expose a getter. All consumers own the same item.
        if (!running()) break
        const item = step.value
        for (const branch of branches) {
          if (!branch.active) continue
          branch.queue.push(item)
          if (branch.queue.length - branch.head === maxLag) full++
        }
        notify()
      }
      return right(undefined)
    } catch (cause) {
      if (cancelled && isCancellation(cause, signal.reason))
        return right(undefined)
      return toRejectedLeft(cause)
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  trace?.broadcast(keys, branches, maxLag, () => full > 0)
  const outcome = await scope.forkAll(tasks)
  if (outcome._tag === 'Left') return outcome
  return right(namedValues(keys, outcome.value))
}

async function* drive(
  generator: AsyncGenerator<ScopedStep, unknown, unknown>,
  child: ScopeSignal,
  retire: () => void,
) {
  try {
    return yield* generator
  } finally {
    child.removeEventListener('abort', retire)
    retire()
  }
}
