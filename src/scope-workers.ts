import type { Left } from './either.ts'
import type { Scope, ScopedTaskHandle } from './scope.ts'

import { incident, type Incident } from './async.ts'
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
import { Suspension } from './request.ts'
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
  let finished = false
  let pumping = false
  let deferredClose:
    | {
        reason: unknown
        resolve: (done: Promise<void>) => void
        failure?: Rejected
      }
    | undefined
  let closePromise: Promise<void> | undefined

  const isClosed = () => closePromise !== undefined

  const done: IteratorResult<Completion, undefined> = {
    done: true,
    value: undefined,
  }

  function enqueue(resolve: Waiter) {
    waiters.push(resolve)
  }

  const finish = (): void => {
    if (finished) return
    finished = true
    owner.untrackReader(close)
    let waiter: Waiter | undefined
    while ((waiter = waiters.shift()) !== undefined) waiter(done)
  }

  const maybeFinish = (): void => {
    if (sourceDone && active.size === 0 && completions.length === 0) {
      finish()
    }
  }

  const deliver = (item: Input, index: number, result: Exit<E, A>): void => {
    if (closePromise) return
    active.delete(index)
    const completion = { item, index, result }
    const waiter = waiters.shift()
    if (waiter === undefined) {
      completions.push(completion)
      return
    }
    waiter({ done: false, value: completion })
    if (sourceDone) maybeFinish()
    else if (!pumping) pump()
  }

  // Both getters can stop the reader. Check again before reading
  // the value and before handing it to a new worker.
  const accept = (next: IteratorResult<Input, unknown>): void => {
    if (closePromise) return
    const exhausted = next.done
    if (isClosed()) return
    if (exhausted) {
      sourceDone = true
      maybeFinish()
      return
    }
    const item = next.value
    if (isClosed()) return
    Suspension.checkItem(item)
    const index = nextIndex++
    const operation = trace?.task('forkEach', task, index)
    if (operation && isClosed()) {
      operation.end()
      return
    }
    const handle = owner.startScopedTask(task, operation, item, index)
    active.set(index, handle)

    void handle.promise.then(
      (result) => deliver(item, index, result),
      (cause) => deliver(item, index, toRejectedLeft(cause)),
    )
  }

  const pump = (): void => {
    if (
      !pumping &&
      !isClosed() &&
      !sourceDone &&
      active.size + completions.length < concurrency
    )
      void fill()
  }

  const fill = async (): Promise<void> => {
    pumping = true

    try {
      if (source === undefined) {
        const open = (items as AsyncIterable<Input>)[Symbol.asyncIterator]
        source =
          typeof open === 'function'
            ? open.call(items)
            : (items as Iterable<Input>)[Symbol.iterator]()
        if (isClosed()) return
      }
      do {
        sourcePull = Promise.resolve(source.next())
        if (closePromise) return
        const next = await sourcePull
        sourcePull = undefined

        accept(next)
      } while (
        !sourceDone &&
        !isClosed() &&
        active.size + completions.length < concurrency
      )
    } catch (cause) {
      sourcePull = undefined
      if (!isClosed()) {
        const primary = toRejectedLeft(cause)
        void close(primary.error, primary)
      } else if (deferredClose) deferredClose.failure = rejected(cause)
    } finally {
      pumping = false
      if (deferredClose) {
        deferredClose.resolve(
          teardown(deferredClose.reason, undefined, deferredClose.failure),
        )
        deferredClose = undefined
      }
    }
  }

  const start = (): void => {
    if (started || finished) return
    started = true

    if (!owner.trackReader(close)) {
      finish()
      return
    }

    pump()
  }

  const close = (
    reason: unknown = forkEachStopped,
    primary?: Left<Rejected>,
  ): Promise<void> => {
    if (closePromise !== undefined) return closePromise
    if (finished) return Promise.resolve()

    // Abort listeners can call iterator.return() synchronously.
    const closingIterator = Promise.withResolvers<void>()
    closePromise = closingIterator.promise
    // A synchronous callback still owns the stack. Let fill publish its
    // source, pull or child before taking the teardown snapshot. A pull
    // already suspended at await is published and can be joined directly.
    if (pumping && sourcePull === undefined && primary === undefined) {
      deferredClose = { reason, resolve: closingIterator.resolve }
    } else closingIterator.resolve(teardown(reason, primary))
    return closePromise
  }

  const teardown = async (
    reason: unknown,
    primary?: Left<Rejected>,
    sourcePullFailure?: Rejected,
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

    const cleanupFailures: Incident<Rejected>[] = []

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
    if (sourcePullFailure !== undefined)
      cleanupFailures.push(incident(sourcePullFailure))
    const sourceCloseFailure = await sourceClose
    if (sourceCloseFailure !== undefined)
      cleanupFailures.push(incident(sourceCloseFailure))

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
    next() {
      start()

      if (finished || isClosed()) return Promise.resolve(done)
      const completion = completions.shift()
      if (completion !== undefined) {
        maybeFinish()
        pump()
        return Promise.resolve({ done: false as const, value: completion })
      }

      const pending = new Promise<IteratorResult<Completion, undefined>>(
        enqueue,
      )
      if (!pumping) pump()
      return pending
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
  cleanupFailures: Incident<Rejected>[],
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
      return rejected(closed.value.cause)
  } catch (cause) {
    return rejected(cause)
  }
  return undefined
}
