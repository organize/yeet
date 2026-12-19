import type { Left } from './either.ts'
import type { Scope, ScopedTaskHandle } from './scope.ts'

import {
  type ForkEachTask,
  type ForkEachCompletion,
  type ForkEachIterator,
  type ForkEachOptions,
  type Exit,
  type Rejected,
  forkEachStopped,
  toRejectedLeft,
  rejected,
} from './async.ts'
import {
  appendChildCleanup,
  appendSettledCleanup,
  leftFromCleanupFailures,
} from './scope-cleanup.ts'
import { drainSource, StreamCloseFailure } from './stream-close.ts'

export function forkEach<Input, E, A>(
  owner: Scope,
  items: Iterable<Input> | AsyncIterable<Input>,
  options: ForkEachOptions,
  task: ForkEachTask<Input, E, A>,
): ForkEachIterator<Input, E, A> {
  let concurrency: number

  type Completion = ForkEachCompletion<Input, E, A>
  type SourceIterator =
    | Iterator<Input, unknown, unknown>
    | AsyncIterator<Input, unknown, unknown>
  type Waiter = (result: IteratorResult<Completion, undefined>) => void

  const trace = owner.trace
  const active = new Map<number, ScopedTaskHandle<E, A>>()
  const completions: Completion[] = []
  const waiters: Waiter[] = []
  let source: SourceIterator | undefined
  let sourcePull: Promise<IteratorResult<Input, unknown>> | undefined
  let nextIndex = 0
  let started = false
  let sourceDone = false
  let closed = false
  let finished = false
  let pumping = false
  let closePromise: Promise<void> | undefined

  const done: IteratorResult<Completion, undefined> = {
    done: true,
    value: undefined,
  }

  const resolveDone = (): void => {
    let waiter: Waiter | undefined
    while ((waiter = waiters.shift()) !== undefined) waiter(done)
  }

  const finish = (): void => {
    if (finished) return
    finished = true
    owner.untrackReader(close)
    resolveDone()
  }

  const maybeFinish = (): void => {
    if (sourceDone && active.size === 0 && completions.length === 0) {
      finish()
    }
  }

  const acquireSource = (): SourceIterator => {
    const asyncIterator = (items as AsyncIterable<Input>)[Symbol.asyncIterator]
    if (typeof asyncIterator === 'function') return asyncIterator.call(items)
    return (items as Iterable<Input>)[Symbol.iterator]()
  }

  const deliver = (completion: Completion): void => {
    const waiter = waiters.shift()
    if (waiter === undefined) {
      completions.push(completion)
      return
    }

    waiter({ done: false, value: completion })
    pump()
  }

  const startTask = (item: Input, index: number): void => {
    const handle = owner.startScopedTask(
      task,
      trace?.task('forkEach', task, index),
      false,
      item,
      index,
    )
    active.set(index, handle)

    void handle.promise.then(
      (result) => {
        if (closed) return
        active.delete(index)
        deliver({ item, index, result })
        maybeFinish()
      },
      (cause) => {
        if (closed) return
        active.delete(index)
        deliver({
          item,
          index,
          result: toRejectedLeft(cause),
        })
        maybeFinish()
      },
    )
  }

  const failFromSource = (cause: unknown): void => {
    const failure = toRejectedLeft(cause)
    void close(failure.error, failure)
  }

  const pump = (): void => {
    if (
      !pumping &&
      !closed &&
      !sourceDone &&
      active.size + completions.length < concurrency
    )
      void fill()
  }

  const fill = async (): Promise<void> => {
    pumping = true

    try {
      while (
        // oxlint-disable-next-line typescript/no-unnecessary-condition
        !closed &&
        !sourceDone &&
        active.size + completions.length < concurrency
      ) {
        source ??= acquireSource()
        sourcePull = Promise.resolve(source.next())
        const next = await sourcePull
        sourcePull = undefined

        // oxlint-disable-next-line typescript/no-unnecessary-condition
        if (closed) return
        if (next.done) {
          sourceDone = true
          maybeFinish()
          return
        }

        const index = nextIndex++
        startTask(next.value, index)
      }
    } catch (cause) {
      sourcePull = undefined
      // oxlint-disable-next-line typescript/no-unnecessary-condition
      if (!closed) failFromSource(cause)
    } finally {
      pumping = false
    }
  }

  const start = (): void => {
    if (started || finished) return
    started = true

    if (!owner.trackReader(close)) {
      closed = true
      finish()
      return
    }

    pump()
  }

  // oxlint-disable-next-line typescript/promise-function-async
  const close = (
    reason: unknown = forkEachStopped(),
    primary?: Left<Rejected>,
  ): Promise<void> => {
    if (closePromise !== undefined) return closePromise
    if (finished) return Promise.resolve()

    closed = true

    // Abort listeners can call iterator.return() synchronously.
    const closingIterator = Promise.withResolvers<void>()
    closePromise = closingIterator.promise
    closingIterator.resolve(teardown(reason, primary))
    return closePromise
  }

  const teardown = async (
    reason: unknown,
    primary?: Left<Rejected>,
  ): Promise<void> => {
    // Claim the source failure before abort handlers or async teardown can race it.
    if (primary !== undefined) owner.fail(primary, reason)

    // Map insertion order is input order. Once closed, completion
    // callbacks no longer remove handles while teardown joins them.
    const pending: Promise<Exit<E, A>>[] = []
    for (const handle of active.values()) {
      handle.scope?.abort(reason)
      pending.push(handle.promise)
    }

    const cleanupFailures: Rejected[] = []
    let sourcePullFailure: Rejected | undefined

    if (sourcePull !== undefined) {
      try {
        await sourcePull
      } catch (cause) {
        sourcePullFailure = rejected(cause)
      }
    }

    const sourceClose =
      !sourceDone && source !== undefined
        ? closeForkEachSource(source, reason)
        : undefined
    const settled = await Promise.allSettled(pending)
    appendWorkerCleanup(cleanupFailures, active, settled, completions)
    if (sourcePullFailure !== undefined) cleanupFailures.push(sourcePullFailure)
    const sourceCloseFailure = await sourceClose
    if (sourceCloseFailure !== undefined)
      cleanupFailures.push(sourceCloseFailure)

    active.clear()
    finish()

    if (owner.closing || owner.currentFailure() !== undefined) {
      owner.appendCleanupFailures(cleanupFailures)
    } else {
      const cleanupFailure = leftFromCleanupFailures(cleanupFailures)
      if (cleanupFailure !== undefined)
        owner.fail(cleanupFailure, reason, cleanupFailures)
    }
  }
  const iterator: ForkEachIterator<Input, E, A> = {
    [Symbol.asyncIterator]() {
      return this
    },
    // oxlint-disable-next-line typescript/promise-function-async
    next() {
      start()

      if (finished || closed) return Promise.resolve(done)
      const completion = completions.shift()
      if (completion !== undefined) {
        maybeFinish()
        pump()
        return Promise.resolve({ done: false as const, value: completion })
      }

      const waiter =
        Promise.withResolvers<IteratorResult<Completion, undefined>>()
      waiters.push(waiter.resolve)
      pump()
      return waiter.promise
    },
    async return() {
      await close()
      return done
    },
    async [Symbol.asyncDispose]() {
      await close()
    },
  }

  try {
    concurrency = options.concurrency
  } catch (cause) {
    finished = true
    owner.fail(toRejectedLeft(cause))
    return iterator
  }
  if (!Number.isSafeInteger(concurrency) || concurrency <= 0) {
    finished = true
    owner.fail(
      toRejectedLeft(
        new TypeError(
          'signal.forkEach() concurrency must be a positive safe integer',
        ),
      ),
    )
  }
  return iterator
}

function appendWorkerCleanup(
  cleanupFailures: Rejected[],
  active: ReadonlyMap<number, unknown>,
  settled: readonly PromiseSettledResult<Exit<unknown, unknown>>[],
  completions: ForkEachCompletion<unknown, unknown, unknown>[],
): void {
  // Delivery transfers responsibility. Until then a finished worker
  // still owes the same cleanup as one that settles during close.
  if (completions.length) {
    completions.sort((a, b) => a.index - b.index)
    let buffered = 0
    let joined = 0
    for (const index of active.keys()) {
      while (
        buffered < completions.length &&
        completions[buffered]!.index < index
      )
        appendChildCleanup(cleanupFailures, completions[buffered++]!.result)
      appendSettledCleanup(cleanupFailures, settled[joined++]!)
    }
    while (buffered < completions.length)
      appendChildCleanup(cleanupFailures, completions[buffered++]!.result)
    completions.length = 0
  } else {
    for (const child of settled) appendSettledCleanup(cleanupFailures, child)
  }
}

async function closeForkEachSource(
  source: Iterator<unknown, unknown> | AsyncIterator<unknown, unknown>,
  reason: unknown,
): Promise<Rejected | undefined> {
  try {
    let closed = await source.return?.(reason)
    if (closed && !closed.done) closed = await drainSource(source, reason)
    if (closed?.value instanceof StreamCloseFailure)
      return rejected(closed.value.error.cause)
  } catch (cause) {
    return rejected(cause)
  }
  return undefined
}
