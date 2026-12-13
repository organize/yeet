import {
  type Aborted,
  type ScopeContext,
  type Exit,
  type ExitError,
  type ForkEachCompletion,
  type ForkEachIterator,
  type ForkEachOptions,
  type ForkEachTask,
  type Rejected,
  type ScopeSignal,
  type ScopeTask,
  type SpawnedTask,
  aborted,
  forkEachStopped,
  rejected,
  raise,
  siblingSettled,
  suppressed,
  toRejectedLeft,
} from './async.ts'
import { broadcast } from './broadcast.ts'
import {
  type Either,
  type InferE,
  type InferA,
  Left,
  Right,
  left,
  right,
} from './either.ts'
import { finishEither } from './generator.ts'
import { domainTag, type DomainTag } from './recover.ts'
import { selectSources, type SelectSource } from './select.ts'

const CLOSED = /* @__PURE__ */ Promise.resolve(undefined)
const NO_CLEANUP_FAILURES: readonly Rejected[] = []

async function runScoped<Eff extends Either<any, any>, Ret>(
  body: ScopeBody<Eff, Ret>,
  scope: ScopeRuntime,
  ms?: number,
): Promise<Either<any, any>> {
  let result: Either<any, any> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    if (ms !== undefined)
      timer = setTimeout(() => scope.fail(left({ _tag: 'Timeout', ms })), ms)
    const gen = body({ raise, signal: scope.signal })
    let value: unknown
    let hasValue = false

    // oxlint-disable-next-line typescript/no-unnecessary-condition
    while (true) {
      const existing = scope.currentFailure()
      if (existing !== undefined) {
        result = existing
        await gen.return(undefined as Ret)
        break
      }

      const pending = hasValue ? gen.next(value) : gen.next()
      const next = await scope.waitForStep(pending)
      if (isScopeFailure(next)) {
        const settled = await pending
        // A delegated scope can finish unwinding after cancellation won
        // this step. Retain its cleanup defects without duplicating those
        // already recorded by owned children.
        const late = settled.value
        if (
          late instanceof Left &&
          late !== next &&
          late !== scope.currentFailure() &&
          isSuppressedError(late.error)
        ) {
          const recorded = scope.currentCleanupFailures()
          scope.appendCleanupFailures(
            cleanupFailuresFromError(late.error).filter(
              (error) => !recorded.includes(error),
            ),
          )
        }
        result = next
        await gen.return(undefined as Ret)
        break
      }

      if (next.done) {
        result = finishEither(next.value)
        break
      }

      const eff = next.value
      if (eff._tag === 'Left') {
        result = eff
        await gen.return(undefined as Ret)
        break
      }
      value = eff.value
      hasValue = true
    }
  } catch (cause) {
    const primary = result ?? scope.currentFailure()
    if (primary?._tag === 'Left') {
      // An interrupted operation may reject with the signal's own reason.
      // Only a distinct failure adds a cleanup defect.
      result =
        scope.signal.aborted && Object.is(cause, scope.signal.reason)
          ? primary
          : withSuppressed(primary, [rejected(cause)])
    } else result = toRejectedLeft(cause)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    const closeFailure = await scope.close()
    const cleanupFailures = scope.currentCleanupFailures()
    if (closeFailure !== undefined && closeFailure !== result) {
      result =
        result?._tag === 'Left'
          ? withSuppressed(
              result,
              cleanupFailures.length === 0
                ? cleanupFailuresFromError(closeFailure.error)
                : cleanupFailures,
            )
          : closeFailure
    }
  }

  return result
}

type ScopeRuntime = {
  readonly waitForStep: <T>(pending: Promise<T>) => Promise<T | Left<any>>
  readonly signal: ScopeSignal
  readonly abort: (reason?: unknown) => void
  readonly close: () => Promise<Left<any> | undefined>
  readonly beginAcquisition: () => boolean
  readonly endAcquisition: () => void
  readonly registerResource: (
    resource: unknown,
    release?: (resource: any) => void | PromiseLike<void>,
  ) => void
  readonly fail: (
    failure: Left<any>,
    reason?: unknown,
    cleanupFailures?: readonly Rejected[],
  ) => void
  readonly appendCleanupFailures: (failures: readonly Rejected[]) => void
  readonly currentFailure: () => Left<any> | undefined
  readonly currentCleanupFailures: () => readonly Rejected[]
}

type ResourceRelease = (resource: any) => void | PromiseLike<void>

class AcquisitionIterator implements AsyncIterableIterator<
  Left<any>,
  any,
  unknown
> {
  #pending: Promise<IteratorResult<Left<any>, any>> | undefined
  // A failed acquisition yields once and then completes.
  #finished = false
  #stopRequested = false
  readonly #done = { done: true, value: undefined } as const
  readonly #owner: ScopeRuntime
  readonly #factory: (signal: ScopeSignal) => unknown
  readonly #release: ResourceRelease | undefined

  constructor(
    owner: ScopeRuntime,
    factory: (signal: ScopeSignal) => unknown,
    release?: ResourceRelease,
  ) {
    this.#owner = owner
    this.#factory = factory
    this.#release = release
  }

  [Symbol.asyncIterator](): this {
    return this
  }

  // oxlint-disable-next-line typescript/promise-function-async
  next(): Promise<IteratorResult<Left<any>, any>> {
    if (this.#finished) {
      return Promise.resolve(this.#done)
    }
    if (this.#pending === undefined) {
      this.#pending = this.#run()
      return this.#pending
    }
    return this.#pending.then(() => this.#done)
  }

  async return(value?: any): Promise<IteratorReturnResult<any>> {
    this.#stopRequested = true
    if (this.#pending !== undefined) await this.#pending
    this.#finished = true
    return { done: true, value }
  }

  async throw(cause?: unknown): Promise<IteratorResult<Left<any>, any>> {
    this.#stopRequested = true
    if (this.#pending !== undefined) await this.#pending
    this.#finished = true
    throw cause
  }

  async #run(): Promise<IteratorResult<Left<any>, any>> {
    const before = dominantFailure(this.#owner)
    if (before !== undefined) return this.#fail(before)

    if (!this.#owner.beginAcquisition()) {
      return this.#fail(left(aborted(this.#owner.signal.reason)))
    }
    try {
      let result: unknown
      try {
        result = await Promise.try(this.#factory, this.#owner.signal)
      } catch (cause) {
        const failure = toRejectedLeft(cause)
        const dominant = dominantFailure(this.#owner)
        if (dominant !== undefined) {
          this.#owner.appendCleanupFailures([failure.error])
          return this.#fail(dominant)
        }
        this.#owner.fail(failure)
        return this.#fail(failure)
      }

      const dominant = dominantFailure(this.#owner)
      if (result instanceof Left) {
        if (dominant !== undefined) return this.#fail(dominant)
        this.#owner.fail(result)
        return this.#fail(result)
      }

      const resource = result instanceof Right ? result.value : result
      try {
        this.#owner.registerResource(resource, this.#release)
      } catch (cause) {
        const registrationFailure = toRejectedLeft(cause)
        const current = dominantFailure(this.#owner)
        if (current !== undefined) {
          this.#owner.appendCleanupFailures([registrationFailure.error])
          return this.#fail(current)
        }
        this.#owner.fail(registrationFailure)
        return this.#fail(registrationFailure)
      }

      const after = dominantFailure(this.#owner)
      if (after !== undefined) return this.#fail(after)

      this.#finished = true
      return this.#stopRequested ? this.#done : { done: true, value: resource }
    } finally {
      this.#owner.endAcquisition()
    }
  }

  #fail(failure: Left<any>): IteratorYieldResult<Left<any>> {
    this.#finished = true
    return { done: false, value: failure }
  }
}

function dominantFailure(owner: ScopeRuntime): Left<any> | undefined {
  const existing = owner.currentFailure()
  if (existing !== undefined) return existing
  const signal = owner.signal
  if (!signal.aborted) return undefined

  const cancellation = left(aborted(signal.reason))
  owner.fail(cancellation, signal.reason)
  return owner.currentFailure() ?? cancellation
}

type ScopedTaskHandle<E, A> = {
  readonly promise: Promise<Exit<E, A>>
  readonly abort: (reason?: unknown) => void
}

function createScopeRuntime(parent?: AbortSignal): ScopeRuntime {
  const controller = new AbortController()
  let observingStep = false
  let stepFailure: Left<any> | undefined
  let children: Set<Promise<Either<any, any>>> | undefined
  let recordedCleanupFailures: Rejected[] | undefined
  type StopReader = (reason: unknown) => Promise<void>
  let readers: Set<StopReader> | undefined
  let opening = 0
  let drained: ReturnType<typeof Promise.withResolvers<void>> | undefined
  let lateFailures: Rejected[] | undefined
  let resources: AsyncDisposableStack | undefined
  let failure: Left<any> | undefined
  let closing = false
  let closePromise: Promise<Left<any> | undefined> | undefined
  let parentCleanup: (() => void) | undefined

  const fail = (
    nextFailure: Left<any>,
    reason = nextFailure.error,
    cleanupFailures: readonly Rejected[] = [],
  ): void => {
    if (failure !== undefined || closing) return
    failure = nextFailure
    if (cleanupFailures.length > 0)
      (recordedCleanupFailures ??= []).push(...cleanupFailures)
    if (observingStep) queueStepFailure(nextFailure)
    if (!controller.signal.aborted) controller.abort(reason)
  }

  function queueStepFailure(primary: Left<any>): void {
    queueMicrotask(() => {
      stepFailure = primary
    })
  }

  function finishStep<T>(value: T): T | Left<any> {
    observingStep = false
    return stepFailure ?? value
  }

  const onParentAbort = (): void => {
    fail(left(aborted(parent?.reason)), parent?.reason)
  }

  if (parent !== undefined) {
    if (parent.aborted) onParentAbort()
    else {
      parent.addEventListener('abort', onParentAbort, { once: true })
      parentCleanup = () => parent.removeEventListener('abort', onParentAbort)
    }
  }

  function acquireScopedResource(
    factory: (signal: ScopeSignal) => unknown,
    release?: ResourceRelease,
  ): AcquisitionIterator {
    if (typeof factory !== 'function') {
      return new AcquisitionIterator(scope, () =>
        toRejectedLeft(
          new TypeError('signal.acquire() requires a resource factory'),
        ),
      )
    }
    if (release !== undefined && typeof release !== 'function') {
      return new AcquisitionIterator(scope, () =>
        toRejectedLeft(
          new TypeError('signal.acquire() release must be a function'),
        ),
      )
    }
    return new AcquisitionIterator(scope, factory, release)
  }

  function stopReaders(): void {
    for (const stop of readers ?? []) void stop(controller.signal.reason)
  }

  function trackReader(stop: StopReader): boolean {
    if (closing || scope.signal.aborted) return false
    if (!readers?.size)
      scope.signal.addEventListener('abort', stopReaders, { once: true })
    ;(readers ??= new Set()).add(stop)
    return true
  }

  function untrackReader(stop: StopReader, errors?: Rejected[]): void {
    readers?.delete(stop)
    if (!readers?.size) scope.signal.removeEventListener('abort', stopReaders)
    if (errors?.length) (lateFailures ??= []).push(...errors)
  }

  function select<const S extends { [K in keyof S]: SelectSource }>(
    sources: S,
  ) {
    return selectSources(sources, {
      start: trackReader,
      finish: untrackReader,
      fail(cause) {
        scope.fail(toRejectedLeft(cause))
      },
    })
  }

  const signal = controller.signal as ScopeSignal
  function method(key: keyof ScopeSignal, value: unknown) {
    Object.defineProperty(signal, key, { configurable: true, value })
  }
  method('acquire', acquireScopedResource)
  method('spawn', spawnScopedTask)
  method('fork', forkScopedTask)
  method('forkAll', forkGroup.bind(undefined, 'forkAll'))
  method('forkFirst', forkGroup.bind(undefined, 'forkFirst'))
  method('forkRace', forkGroup.bind(undefined, 'forkRace'))
  method(
    'broadcast',
    async (
      source: Parameters<typeof broadcast>[1],
      consumers: Parameters<typeof broadcast>[2],
      options: Parameters<typeof broadcast>[3],
    ) =>
      forkScopedTask(
        async (child) => await broadcast(child, source, consumers, options),
      ),
  )
  method('select', select)
  method('forkEach', forkEachScopedTasks)

  const scope = {
    // The driver must join next() even if cancellation wins. Order its
    // settlement reaction against a single failure microtask, without
    // retaining a Promise.race reaction for every yield in a long-lived scope.
    // oxlint-disable-next-line typescript/promise-function-async
    waitForStep<T>(pending: Promise<T>): Promise<T | Left<any>> {
      observingStep = true
      const step = Promise.resolve(pending).then(finishStep<T>)
      if (failure) queueStepFailure(failure)
      return step
    },
    signal,
    abort(reason?: unknown) {
      if (!controller.signal.aborted) controller.abort(reason)
    },
    // oxlint-disable-next-line typescript/promise-function-async
    close: () => {
      if (closePromise) return closePromise
      closing = true
      parentCleanup?.()
      // Keep the await boundary without allocating a fresh close promise
      // when no child, acquisition, reader or resource needs to unwind.
      if (
        !children?.size &&
        !opening &&
        !readers?.size &&
        !resources &&
        !lateFailures &&
        !failure
      )
        return CLOSED
      closePromise = closeScope()
      return closePromise
    },
    beginAcquisition() {
      if (closing) return false
      opening++
      return true
    },
    endAcquisition() {
      if (--opening === 0) drained?.resolve()
    },
    registerResource(resource, release) {
      resources ??= new AsyncDisposableStack()
      if (release === undefined) resources.use(resource as Disposable)
      else resources.adopt(resource, release)
    },
    fail,
    appendCleanupFailures(cleanupFailures) {
      if (cleanupFailures.length === 0) return
      if (closing) {
        ;(lateFailures ??= []).push(...cleanupFailures)
        return
      }
      if (failure === undefined) {
        const cleanupFailure = leftFromCleanupFailures(cleanupFailures)
        if (cleanupFailure !== undefined)
          fail(cleanupFailure, undefined, cleanupFailures)
        return
      }
      failure = withSuppressed(failure, cleanupFailures)
      recordedCleanupFailures ??= []
      recordedCleanupFailures.push(...cleanupFailures)
    },
    currentFailure: () => failure,
    currentCleanupFailures: () =>
      recordedCleanupFailures ?? NO_CLEANUP_FAILURES,
  } as const satisfies ScopeRuntime

  async function closeScope(): Promise<Left<any> | undefined> {
    if (
      (children?.size || opening || readers?.size) &&
      !controller.signal.aborted
    ) {
      controller.abort(new DOMException('Scope closed', 'AbortError'))
    }

    // Snapshot ordinary children before awaiting other teardown. forkEach
    // owns and joins its own workers in input order through its reader.
    const pending = children?.size ? Promise.allSettled(children) : undefined
    if (opening) {
      drained = Promise.withResolvers<void>()
      await drained.promise
    }
    if (readers?.size) {
      await Promise.all(
        Array.from(
          readers,
          async (stop) => await stop(controller.signal.reason),
        ),
      )
    }
    let cleanupFailures: Rejected[] | undefined
    if (pending) {
      const childFailures = cleanupFailuresFromSettledChildren(await pending)
      if (childFailures.length > 0) cleanupFailures = childFailures
    }

    if (lateFailures?.length) {
      ;(cleanupFailures ??= []).push(...lateFailures)
    }

    if (resources !== undefined) {
      try {
        await resources.disposeAsync()
      } catch (cause) {
        const resourceFailures = cleanupFailuresFromDispose(cause)
        if (cleanupFailures === undefined) cleanupFailures = resourceFailures
        else cleanupFailures.push(...resourceFailures)
      }
    }

    if (cleanupFailures === undefined) return failure
    recordedCleanupFailures ??= []
    recordedCleanupFailures.push(...cleanupFailures)
    return leftFromCleanupFailures(cleanupFailures, failure)
  }

  async function* spawnScopedTask<E, A>(
    task: ScopeTask<E, A>,
  ): AsyncGenerator<Left<Aborted>, SpawnedTask<E, A>> {
    if (closing || signal.aborted) return yield* left(aborted(signal.reason))
    const outcome = forkScopedTask(task).then((result) => {
      if (result._tag === 'Left') scope.fail(result)
      return result
    })
    // oxlint-disable-next-line typescript/promise-function-async
    return { join: () => outcome }
  }

  // oxlint-disable-next-line typescript/promise-function-async
  function forkScopedTask<E, A>(task: ScopeTask<E, A>): Promise<Exit<E, A>> {
    return startScopedTask(task).promise
  }

  // oxlint-disable-next-line typescript/promise-function-async
  function forkGroup(
    mode: 'forkAll' | 'forkFirst' | 'forkRace',
    tasks: readonly ScopeTask<any, any>[],
  ): Promise<Exit<any, any>> {
    if (failure !== undefined)
      return Promise.resolve(left(aborted(signal.reason)))
    if (tasks.length === 0) {
      if (mode === 'forkAll') return Promise.resolve(right([]))
      const empty =
        mode === 'forkFirst'
          ? left([])
          : toRejectedLeft(
              new TypeError('signal.forkRace() requires at least one task'),
            )
      return Promise.resolve(empty)
    }

    const handles: (ScopedTaskHandle<any, any> | undefined)[] = []
    let collected: unknown[] | undefined
    let remaining = tasks.length
    let settled = false
    return new Promise((resolve) => {
      for (let index = 0; index < tasks.length; index++) {
        const handle = startScopedTask(tasks[index] as ScopeTask<any, any>)
        handles[index] = handle
        void handle.promise.then(async (result) => {
          if (settled) return
          handles[index] = undefined
          if (
            (mode === 'forkAll' && result._tag === 'Right') ||
            (mode === 'forkFirst' && result._tag === 'Left')
          ) {
            collected ??= []
            collected[index] =
              result._tag === 'Right' ? result.value : result.error
            if (--remaining > 0) return
            settled = true
            if (mode === 'forkAll') resolve(right(collected))
            else resolve(left(collected))
            return
          }

          settled = true
          const cleanup = await abortAndCollectScopedTasks(
            handles,
            result._tag === 'Left' ? result.error : siblingSettled(),
          )
          // A parent abort already owns the outcome. The task handles have
          // reported their late cleanup failures to this scope as they settled.
          const interrupted = scope.currentFailure()
          if (interrupted) {
            resolve(left(aborted(signal.reason)))
            return
          }
          const final =
            result._tag === 'Left'
              ? withSuppressed(result, cleanup)
              : (leftFromCleanupFailures(cleanup) ?? result)
          resolve(final)
        })
      }
    })
  }

  function forkEachScopedTasks<Input, E, A>(
    items: Iterable<Input> | AsyncIterable<Input>,
    options: ForkEachOptions,
    task: ForkEachTask<Input, E, A>,
  ): ForkEachIterator<Input, E, A> {
    const concurrency = options.concurrency

    type Completion = ForkEachCompletion<Input, E, A>
    type SourceIterator =
      | Iterator<Input, unknown, unknown>
      | AsyncIterator<Input, unknown, unknown>
    type Waiter = ReturnType<
      typeof Promise.withResolvers<IteratorResult<Completion, undefined>>
    >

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
      while ((waiter = waiters.shift()) !== undefined) waiter.resolve(done)
    }

    const finish = (): void => {
      if (finished) return
      finished = true
      untrackReader(close)
      resolveDone()
    }

    const maybeFinish = (): void => {
      if (sourceDone && active.size === 0 && completions.length === 0) {
        finish()
      }
    }

    const acquireSource = (): SourceIterator => {
      const asyncIterator = (items as AsyncIterable<Input>)[
        Symbol.asyncIterator
      ]
      if (typeof asyncIterator === 'function') return asyncIterator.call(items)
      return (items as Iterable<Input>)[Symbol.iterator]()
    }

    const deliver = (completion: Completion): void => {
      const waiter = waiters.shift()
      if (waiter === undefined) {
        completions.push(completion)
        return
      }

      waiter.resolve({ done: false, value: completion })
      void pump()
    }

    const startTask = (item: Input, index: number): void => {
      const handle = startScopedTask(task, false, item, index)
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

    const pump = async (): Promise<void> => {
      if (pumping || closed || finished) return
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

      if (!trackReader(close)) {
        closed = true
        finish()
        return
      }

      void pump()
    }

    // oxlint-disable-next-line typescript/promise-function-async
    function close(
      reason: unknown = forkEachStopped(),
      primary?: Left<Rejected>,
    ): Promise<void> {
      if (closePromise !== undefined) return closePromise
      if (finished) return Promise.resolve()

      closed = true
      completions.length = 0

      // Abort listeners can call iterator.return() synchronously.
      const closingIterator = Promise.withResolvers<void>()
      closePromise = closingIterator.promise
      closingIterator.resolve(teardown())
      return closePromise

      async function teardown(): Promise<void> {
        // Claim the source failure before abort handlers or async teardown can race it.
        if (primary !== undefined) scope.fail(primary, reason)

        const pending = [...active.entries()].sort(
          ([leftIndex], [rightIndex]) => leftIndex - rightIndex,
        )
        for (const [, handle] of pending) handle.abort(reason)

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
          !sourceDone && source?.return !== undefined
            ? closeForkEachSource(source, reason)
            : undefined
        const settled = await Promise.allSettled(
          pending.map(
            // oxlint-disable-next-line typescript/promise-function-async
            ([, handle]) => handle.promise,
          ),
        )
        cleanupFailures.push(...cleanupFailuresFromSettledChildren(settled))
        if (sourcePullFailure !== undefined)
          cleanupFailures.push(sourcePullFailure)
        const sourceCloseFailure = await sourceClose
        if (sourceCloseFailure !== undefined)
          cleanupFailures.push(sourceCloseFailure)

        active.clear()
        finish()

        if (closing || scope.currentFailure() !== undefined) {
          scope.appendCleanupFailures(cleanupFailures)
        } else {
          const cleanupFailure = leftFromCleanupFailures(cleanupFailures)
          if (cleanupFailure !== undefined)
            scope.fail(cleanupFailure, reason, cleanupFailures)
        }
      }
    }

    const iterator: ForkEachIterator<Input, E, A> = {
      [Symbol.asyncIterator]() {
        return this
      },
      async next() {
        start()

        const completion = completions.shift()
        if (completion !== undefined) {
          maybeFinish()
          void pump()
          return { done: false, value: completion }
        }
        if (finished || closed) return done

        const waiter =
          Promise.withResolvers<IteratorResult<Completion, undefined>>()
        waiters.push(waiter)
        void pump()
        return await waiter.promise
      },
      async return() {
        await close()
        return done
      },
      async [Symbol.asyncDispose]() {
        await close()
      },
    }

    if (!Number.isSafeInteger(concurrency) || concurrency <= 0) {
      finished = true
      scope.fail(
        toRejectedLeft(
          new TypeError(
            'signal.forkEach() concurrency must be a positive safe integer',
          ),
        ),
      )
    }
    return iterator
  }

  function startScopedTask<E, A>(
    task: ScopeTask<E, A> | ForkEachTask<any, E, A>,
    trackChild = true,
    item?: unknown,
    index = -1,
  ): ScopedTaskHandle<E, A> {
    if (closing) {
      const result = left(aborted(controller.signal.reason)) as Exit<E, A>
      return {
        promise: Promise.resolve(result),
        abort: () => {},
      }
    }

    const childScope = createScopeRuntime(scope.signal)
    const existing = childScope.currentFailure()
    if (existing !== undefined) {
      return {
        promise: Promise.resolve(existing as Exit<E, A>),
        abort: childScope.abort,
      }
    }

    const childPromise = runScopedTask(childScope, task, item, index)

    if (trackChild) {
      children ??= new Set()
      children.add(childPromise)
      void childPromise.then(
        (result) => {
          recordLateCleanupFailures(result)
          untrackScopedTask(childPromise)
        },
        (cause) => {
          recordLateCleanupFailures(toRejectedLeft(cause))
          untrackScopedTask(childPromise)
        },
      )
    }

    return {
      promise: childPromise,
      abort: childScope.abort,
    }
  }

  function recordLateCleanupFailures(result: Either<any, any>): void {
    if (closing) return

    const currentFailure = failure
    if (currentFailure === undefined) return

    const cleanupFailures =
      result._tag === 'Left'
        ? cleanupFailuresFromError(result.error)
        : NO_CLEANUP_FAILURES
    if (cleanupFailures.length > 0) {
      failure = withSuppressed(currentFailure, cleanupFailures)
      recordedCleanupFailures ??= []
      recordedCleanupFailures.push(...cleanupFailures)
    }
  }

  function untrackScopedTask(childPromise: Promise<Either<any, any>>): void {
    children?.delete(childPromise)
    if (children?.size === 0) children = undefined
  }

  return scope
}

async function closeForkEachSource(
  source: Iterator<unknown, unknown> | AsyncIterator<unknown, unknown>,
  reason: unknown,
): Promise<Rejected | undefined> {
  try {
    await source.return?.(reason)
  } catch (cause) {
    return rejected(cause)
  }
  return undefined
}

async function runScopedTask<E, A>(
  childScope: ScopeRuntime,
  task: ScopeTask<E, A> | ForkEachTask<any, E, A>,
  item?: unknown,
  index = -1,
): Promise<Exit<E, A>> {
  let result: Exit<E, A>

  try {
    const taskResult =
      index === -1
        ? await Promise.try(task as ScopeTask<E, A>, childScope.signal)
        : await Promise.try(
            task as ForkEachTask<unknown, E, A>,
            item,
            childScope.signal,
            index,
          )
    result = finishScopedTaskResult(childScope, taskResult as Exit<E, A>)
  } catch (cause) {
    result = finishScopedTaskResult(
      childScope,
      toRejectedLeft(cause) as Exit<E, A>,
    )
  }

  const ownedFailure = childScope.currentFailure()
  const closeFailure = await childScope.close()
  if (closeFailure === undefined || closeFailure === result) return result

  if (result === ownedFailure) return closeFailure as Exit<E, A>

  const cleanupFailures = childScope.currentCleanupFailures()
  return (
    result._tag === 'Left'
      ? withSuppressed(
          result,
          cleanupFailures.length === 0
            ? cleanupFailuresFromError(closeFailure.error)
            : cleanupFailures,
        )
      : closeFailure
  ) as Exit<E, A>
}

function finishScopedTaskResult<E, A>(
  childScope: ScopeRuntime,
  result: Exit<E, A>,
): Exit<E, A> {
  const failure = childScope.currentFailure()
  if (failure === undefined) return result
  if (failure === result) return result
  if (result._tag === 'Right') return failure as Exit<E, A>

  const cleanupFailures = cleanupFailuresFromError(result.error)
  return cleanupFailures.length === 0
    ? (failure as Exit<E, A>)
    : (withSuppressed(failure, cleanupFailures) as Exit<E, A>)
}

async function abortAndCollectScopedTasks(
  handles: readonly (ScopedTaskHandle<any, any> | undefined)[],
  reason: unknown,
): Promise<readonly Rejected[]> {
  const promises: Promise<Exit<any, any>>[] = []
  for (const handle of handles) {
    if (handle === undefined) continue

    handle.abort(reason)
    promises.push(handle.promise)
  }

  if (promises.length === 0) return []
  return cleanupFailuresFromSettledChildren(await Promise.allSettled(promises))
}

function cleanupFailuresFromSettledChildren(
  settled: readonly PromiseSettledResult<Either<any, any>>[],
): Rejected[] {
  const failures: Rejected[] = []

  for (const result of settled) {
    if (result.status === 'rejected') {
      failures.push(rejected(result.reason))
      continue
    }

    if (result.value._tag === 'Left') {
      appendCleanupFailures(result.value.error, failures)
    }
  }

  return failures
}

function cleanupFailuresFromDispose(cause: unknown): Rejected[] {
  const failures: Rejected[] = []
  while (cause instanceof SuppressedError) {
    failures.push(rejected(cause.error))
    cause = cause.suppressed
  }
  failures.push(rejected(cause))
  return failures
}

function cleanupFailuresFromError(error: unknown): readonly Rejected[] {
  const failures: Rejected[] = []
  appendCleanupFailures(error, failures)
  return failures.length === 0 ? NO_CLEANUP_FAILURES : failures
}

function appendCleanupFailures(error: unknown, failures: Rejected[]): void {
  if (isRejectedError(error)) {
    failures.push(error)
    return
  }
  if (!isSuppressedError(error)) return

  for (const suppressedError of error.suppressed) {
    appendCleanupFailures(suppressedError, failures)
  }
}

function leftFromCleanupFailures(
  cleanupFailures: readonly Rejected[],
  primary?: Left<any>,
): Left<any> | undefined {
  if (cleanupFailures.length === 0) return primary
  if (primary !== undefined) return withSuppressed(primary, cleanupFailures)

  const first = cleanupFailures[0] as Rejected
  return cleanupFailures.length === 1
    ? left(first)
    : left(suppressed(first, cleanupFailures.slice(1)))
}

function withSuppressed(
  primary: Left<any>,
  cleanupFailures: readonly Rejected[],
): Left<any> {
  if (cleanupFailures.length === 0) return primary

  const error = primary.error
  return left(
    isSuppressedError(error)
      ? suppressed(error.error, [...error.suppressed, ...cleanupFailures])
      : suppressed(error, cleanupFailures),
  )
}

function isRejectedError(error: unknown): error is Rejected {
  return (
    error !== null &&
    typeof error === 'object' &&
    (error as { readonly _tag?: unknown })._tag === 'Rejected'
  )
}

function isSuppressedError(error: unknown): error is {
  readonly _tag: 'Suppressed'
  readonly error: unknown
  readonly suppressed: readonly unknown[]
} {
  return (
    error !== null &&
    typeof error === 'object' &&
    (error as { readonly _tag?: unknown })._tag === 'Suppressed' &&
    Array.isArray((error as { readonly suppressed?: unknown }).suppressed)
  )
}

function isScopeFailure<Eff, Ret>(
  result: IteratorResult<Eff, Ret> | Left<any>,
): result is Left<any> {
  return !('done' in result)
}

// Combine domain errors before adding ExitError. A failed cleanup can suppress
// any primary from the body, including a spawned failure or returned Left.
type GeneratorErrors<Eff, Ret> = InferE<Eff> | InferE<Extract<Ret, Left<any>>>
type ScopedOutcome<Eff, Ret> = Promise<
  Exit<
    Exclude<GeneratorErrors<Eff, Ret>, ExitError<never>>,
    Exclude<Ret, Left<any>>
  >
>

export { either } from './flow.ts'

type ScopeBody<Eff extends Either<any, any>, Ret> = (
  context: ScopeContext,
) => AsyncGenerator<Eff, Ret, unknown>

/** Run an async generator with child ownership, cancellation and joined cleanup.
 * Even a body with no yields can fail during selection or scope teardown.
 */
export function scoped<Eff extends Either<any, any>, Ret>(
  body: ScopeBody<Eff, Ret>,
): ScopedOutcome<Eff, Ret>
export function scoped<Eff extends Either<any, any>, Ret>(
  parent: AbortSignal,
  body: ScopeBody<Eff, Ret>,
): ScopedOutcome<Eff, Ret>
// oxlint-disable-next-line typescript/promise-function-async
export function scoped<Eff extends Either<any, any>, Ret>(
  parentOrBody: AbortSignal | ScopeBody<Eff, Ret>,
  body?: ScopeBody<Eff, Ret>,
): Promise<Either<any, any>> {
  const run = typeof parentOrBody === 'function' ? parentOrBody : body
  if (!run)
    return Promise.resolve(
      toRejectedLeft(new TypeError('scoped requires an async generator')),
    )
  const scope = createScopeRuntime(
    typeof parentOrBody === 'function' ? undefined : parentOrBody,
  )
  return runScoped(run, scope)
}

/** The scope's own time budget expired. */
export type Timeout = { readonly _tag: 'Timeout'; readonly ms: number }

function checkDelay(ms: number): Left<Rejected> | undefined {
  if (!Number.isInteger(ms) || ms < 0 || ms > 2_147_483_647)
    return toRejectedLeft(
      new RangeError('Expected an integer delay between 0 and 2147483647 ms'),
    )
  return undefined
}

/** Abort on expiry and wait for the scope to finish unwinding. */
// oxlint-disable-next-line typescript/promise-function-async
export function deadline<Eff extends Either<any, any>, Ret>(
  options: { readonly ms: number; readonly signal?: AbortSignal },
  body: ScopeBody<Eff, Ret>,
): ScopedOutcome<Eff | Left<Timeout>, Ret> {
  try {
    const { ms, signal } = options
    const invalid = checkDelay(ms)
    if (invalid) return Promise.resolve(invalid)
    if (signal?.aborted) return Promise.resolve(left(aborted(signal.reason)))
    if (ms === 0) return Promise.resolve(left({ _tag: 'Timeout', ms }))
    return runScoped(body, createScopeRuntime(signal), ms)
  } catch (cause) {
    return Promise.resolve(toRejectedLeft(cause))
  }
}

// oxlint-disable-next-line typescript/promise-function-async
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    function finish() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal?.addEventListener('abort', finish, { once: true })
  })
}

// Contextual typing checks options before it infers an inline generator's
// yields. Allow strings during that pass, then check the inferred tags.
type RetryTag<Eff, Ret> =
  Either<any, any> extends Eff ? string : DomainTag<GeneratorErrors<Eff, Ret>>

/** Retry selected primary domain failures after each scope closes. */
export async function retry<Eff extends Either<any, any>, Ret>(
  options: {
    readonly attempts: number
    readonly on: readonly RetryTag<Eff, Ret>[]
    readonly backoffMs?: number
    readonly signal?: AbortSignal
  },
  body: ScopeBody<Eff, Ret>,
): ScopedOutcome<Eff, Ret> {
  const { attempts, on, backoffMs = 0, signal } = options
  if (!Number.isSafeInteger(attempts) || attempts < 1)
    return toRejectedLeft(
      new RangeError('Expected a positive safe integer number of attempts'),
    )
  const invalid = checkDelay(backoffMs)
  if (invalid) return invalid
  const tags: readonly string[] = on
  for (let n = 1; ; n++) {
    if (signal?.aborted) return left(aborted(signal.reason))
    const result = await runScoped(body, createScopeRuntime(signal))
    if (result._tag === 'Right' || n === attempts) return result
    try {
      const tag = domainTag(result.error)
      if (tag === undefined || !tags.includes(tag)) return result
    } catch (cause) {
      return toRejectedLeft(cause)
    }
    if (signal?.aborted) return left(aborted(signal.reason))
    if (backoffMs) await pause(backoffMs, signal)
  }
}

/**
 * Yields an `Either` and unwraps the success value, for use inside a
 * {@link validate} generator. Unlike `yield*` inside {@link either}, a `Left`
 * does **not** short-circuit: all checks run and errors are accumulated.
 *
 * Returns `undefined` when the value is a `Left`; the caller should treat the
 * result as potentially undefined within the generator body.
 *
 * @param e - An `Either` value to check.
 */
function* check<E, A>(
  e: Either<E, A>,
): Generator<Either<E, A>, A | undefined, undefined> {
  yield e
  return e._tag === 'Right' ? e.value : undefined
}

/** The type of the {@link check} function, for use in generator signatures. */
export type Check = typeof check

/**
 * Runs a generator as a validation computation, accumulating **all** errors
 * rather than stopping at the first `Left`.
 *
 * Each `Either` should be yielded via the injected {@link check} helper, which
 * allows the generator to continue past failures. If any errors were collected,
 * returns `Left<E[]>`; otherwise returns `Right<Ret>`.
 *
 * @param fn - A function that receives `check` and returns a generator.
 *
 * @example
 * ```ts
 * const result = validate(function* (check) {
 *   const age  = yield* check(validateAge(input.age))
 *   const name = yield* check(validateName(input.name))
 *   return { age, name }
 * })
 * ```
 */
export function validate<Eff extends Either<any, any>, Ret>(
  fn: (check: Check) => Generator<Eff, Ret>,
): Either<(InferE<Eff> | Rejected)[], Ret> {
  let errors: (InferE<Eff> | Rejected)[] | undefined
  try {
    const gen = fn(check)
    let next = gen.next()

    while (!next.done) {
      const eff = next.value
      if (eff._tag === 'Left') (errors ??= []).push(eff.error)
      next = gen.next()
    }

    return errors === undefined ? right(next.value) : left(errors)
  } catch (cause) {
    ;(errors ??= []).push(rejected(cause))
    return left(errors)
  }
}

/**
 * Runs a generator as a "first success" computation. Yields are tried in
 * order; the first `Right` short-circuits and is returned. If every yielded
 * value fails, returns `Left<E[]>` with all collected errors.
 *
 * @param fn - A zero-argument function that returns a generator of `Either` values.
 *
 * @example
 * ```ts
 * const result = firstOf(function* () {
 *   yield fetchFromCache()   // Left → continue
 *   yield fetchFromDb()      // Left → continue
 *   yield fetchFromApi()     // Right → return immediately
 * })
 * ```
 */
export function firstOf<Eff extends Either<any, any>, Ret>(
  fn: () => Generator<Eff, Ret>,
): Either<(InferE<Eff> | Rejected)[], InferA<Eff> | Ret> {
  let errors: (InferE<Eff> | Rejected)[] | undefined
  try {
    const gen = fn()
    let next = gen.next()

    while (!next.done) {
      const eff = next.value
      if (eff._tag === 'Right') {
        gen.return(undefined as Ret)
        return right(eff.value)
      }
      ;(errors ??= []).push(eff.error)
      next = gen.next()
    }

    return errors === undefined ? right(next.value) : left(errors)
  } catch (cause) {
    ;(errors ??= []).push(rejected(cause))
    return left(errors)
  }
}

/**
 * The result of a {@link collect} computation, partitioned into errors and
 * success values.
 *
 * @typeParam E - The error type.
 * @typeParam A - The success type.
 */
export type Collected<E, A> = { errors: E[]; values: A[] }

/**
 * Runs a generator as a collection computation. Every `Either` is yielded and
 * partitioned. `Left` values go into `errors`, `Right` values into `values`.
 * Never short-circuits; always returns a {@link Collected} result.
 *
 * @param fn - A zero-argument function that returns a `void`-returning generator.
 *
 * @example
 * ```ts
 * const { errors, values } = collect(function* () {
 *   for (const item of items) yield validate(item)
 * })
 * ```
 */
export function collect<Eff extends Either<any, any>>(
  fn: () => Generator<Eff, void>,
): Collected<InferE<Eff> | Rejected, InferA<Eff>> {
  const errors: (InferE<Eff> | Rejected)[] = []
  const values: InferA<Eff>[] = []
  try {
    const gen = fn()
    let next = gen.next()

    while (!next.done) {
      const eff = next.value
      if (eff._tag === 'Left') errors.push(eff.error)
      else values.push(eff.value)
      next = gen.next()
    }
  } catch (cause) {
    errors.push(rejected(cause))
  }
  return { errors, values }
}

/**
 * A value or thunk accepted by {@link all} and {@link collectAll}.
 *
 * Promise rejections, rejected thenables, and synchronous throws from thunks
 * are captured as `Left<Rejected>`.
 */
export type AllInput<E = unknown, A = unknown> =
  | Either<E, A>
  | PromiseLike<Either<E, A>>
  | (() => Either<E, A> | PromiseLike<Either<E, A>>)

type AwaitedAllInput<T> = T extends () => infer R ? Awaited<R> : Awaited<T>

/** Extracts the error type from an {@link AllInput}. */
export type AllError<T> = InferE<AwaitedAllInput<T>>

/** Extracts the success type from an {@link AllInput}. */
export type AllValue<T> = InferA<AwaitedAllInput<T>>

/** Tuple of success values produced by {@link all}. */
export type AllValues<T extends readonly unknown[]> = {
  -readonly [K in keyof T]: AllValue<T[K]>
}

type IsAsyncAllInput<T> = T extends () => infer R
  ? R extends PromiseLike<unknown>
    ? true
    : false
  : T extends PromiseLike<unknown>
    ? true
    : false

type HasAsyncAllInput<T extends readonly unknown[]> = true extends {
  [K in keyof T]: IsAsyncAllInput<T[K]>
}[number]
  ? true
  : false

type CanRejectAllInput<T> = T extends PromiseLike<unknown> | (() => unknown)
  ? true
  : false

type HasRejectableAllInput<T extends readonly unknown[]> = true extends {
  [K in keyof T]: CanRejectAllInput<T[K]>
}[number]
  ? true
  : false

type AllResultError<T extends readonly unknown[]> =
  | AllError<T[number]>
  | (HasRejectableAllInput<T> extends true ? Rejected : never)

/** Return type produced by {@link all}. */
export type AllResult<T extends readonly AllInput<any, any>[]> =
  HasAsyncAllInput<T> extends true
    ? Promise<Either<AllResultError<T>, AllValues<T>>>
    : Either<AllResultError<T>, AllValues<T>>

/** Return type produced by {@link collectAll}. */
export type CollectAllResult<T extends readonly AllInput<any, any>[]> =
  HasAsyncAllInput<T> extends true
    ? Promise<Collected<AllResultError<T>, AllValue<T[number]>>>
    : Collected<AllResultError<T>, AllValue<T[number]>>

/**
 * Runs `Either` values and `Promise<Either>` values together, returning the
 * first `Left` by input order or all success values as a tuple.
 *
 * Async inputs are observed concurrently with `Promise.all`. Promise rejections
 * and synchronous throws from thunk inputs are captured as `Left<Rejected>`.
 *
 * @param inputs - Eithers, promises of Eithers, or thunks that produce them.
 *
 * @example
 * ```ts
 * const result = await either(async function* () {
 *   const [user, settings] = yield* await all([
 *     fetchUser(id),
 *     fetchSettings(id),
 *   ])
 *
 *   return { user, settings }
 * })
 * ```
 */
export function all<const T extends readonly AllInput<any, any>[]>(
  inputs: T,
): AllResult<T> {
  return settleInputs(inputs, finishAll) as AllResult<T>
}

/**
 * Runs `Either` values and `Promise<Either>` values together, partitioning all
 * successes and failures without short-circuiting.
 *
 * Async inputs are observed concurrently with `Promise.all`. Promise rejections
 * and synchronous throws from thunk inputs are captured as `Rejected` errors.
 *
 * @param inputs - Eithers, promises of Eithers, or thunks that produce them.
 */
export function collectAll<const T extends readonly AllInput<any, any>[]>(
  inputs: T,
): CollectAllResult<T> {
  return settleInputs(inputs, finishCollectAll) as CollectAllResult<T>
}

function settleInputs<T>(
  inputs: readonly AllInput<any, any>[],
  finish: (results: Either<any, any>[]) => T,
): T | Promise<T> {
  const results: Either<any, any>[] = []
  let pending: Promise<Either<any, any>>[] | undefined
  let lastPending = -1
  for (let index = 0; index < inputs.length; index++) {
    const input = inputs[index]!
    try {
      const value = typeof input === 'function' ? input() : input
      if (isPromiseLike(value)) {
        // Leave a hole. Only actual promises need to participate in the join.
        const job = Promise.resolve(value).then(undefined, toRejectedLeft)
        ;(pending ??= []).push(job)
        lastPending = index
      } else results[index] = value
    } catch (cause) {
      results[index] = toRejectedLeft(cause)
    }
  }

  if (!pending) return finish(results)
  if (results.length === 0) return Promise.all(pending).then(finish)
  if (pending.length === 1) {
    return pending[0]!.then((value) => {
      results[lastPending] = value
      return finish(results)
    })
  }
  return Promise.all(pending).then((values) => {
    let next = 0
    for (let i = 0; next < values.length; i++) {
      if (!Object.hasOwn(results, i)) results[i] = values[next++]!
    }
    return finish(results)
  })
}

function finishAll(results: Either<any, any>[]): Either<any, any[]> {
  for (const result of results) {
    if (result._tag === 'Left') return result
  }

  // This buffer belongs to the runner. After every input has succeeded it
  // can carry the unwrapped tuple back to the caller.
  const values: any[] = results
  for (let index = 0; index < results.length; index++) {
    values[index] = (results[index] as Right<any>).value
  }
  return right(values)
}

function finishCollectAll(results: Either<any, any>[]): Collected<any, any> {
  const errors: any[] = []
  const values: any[] = results
  let successes = 0

  for (let index = 0; index < results.length; index++) {
    const result = results[index] as Either<any, any>
    if (result._tag === 'Left') errors.push(result.error)
    else values[successes++] = result.value
  }

  values.length = successes
  return { errors, values }
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { readonly then?: unknown }).then === 'function'
  )
}

export { ensure, ensureNotNull } from './guards.ts'
