import {
  type Aborted,
  type ScopeDomainError,
  type Exit,
  type ForkEachCompletion,
  type ForkEachIterator,
  type ForkEachOptions,
  type ForkEachTask,
  type OutcomeValue,
  type Rejected,
  type ScopeSignal,
  type ScopeTask,
  type SpawnedTask,
  aborted,
  forkEachStopped,
  rejected,
  siblingSettled,
  toRejectedLeft,
} from './async.ts'
import { broadcast } from './broadcast.ts'
import { type Either, type InferE, Left, Right, left, right } from './either.ts'
import { domainTag, type DomainTag } from './recover.ts'
import {
  NO_CLEANUP_FAILURES,
  cleanupFailuresFromDispose,
  cleanupFailuresFromError,
  cleanupFailuresFromSettledChildren,
  leftFromCleanupFailures,
  withSuppressed,
} from './scope-cleanup.ts'
import {
  runScoped,
  runScopedTask,
  type ScopeBody,
  type ScopeRuntime,
} from './scope-task.ts'
import { selectSources, type SelectSource } from './select.ts'
import { StreamCloseFailure } from './stream-close.ts'
import { traceOf, type TraceNode } from './trace-context.ts'

const CLOSED = /* @__PURE__ */ Promise.resolve(undefined)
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
    const acquisition = this.#owner.trace?.child('acquire')
    try {
      let result: unknown
      try {
        // Await a native promise directly. A synchronous throw still crosses
        // the same microtask boundary as a rejection before we check abort.
        const factory = this.#factory
        let pending: unknown
        try {
          pending = factory(this.#owner.signal)
        } catch (cause) {
          pending = Promise.reject(cause)
        }
        result = await pending
      } catch (cause) {
        const failure = toRejectedLeft(cause)
        acquisition?.end(failure)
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
        acquisition?.end(result)
        if (dominant !== undefined) return this.#fail(dominant)
        this.#owner.fail(result)
        return this.#fail(result)
      }

      const resource = result instanceof Right ? result.value : result
      try {
        this.#owner.registerResource(resource, this.#release, acquisition)
        acquisition?.end()
      } catch (cause) {
        const registrationFailure = toRejectedLeft(cause)
        acquisition?.end(registrationFailure)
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
      // A revoked proxy can fail during outcome inspection, before registration.
      if (acquisition && !acquisition.ended) acquisition.reject()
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
  readonly abort: (reason?: unknown, cause?: number) => void
  readonly trace?: TraceNode
}

type StopReader = (reason: unknown) => Promise<void>

type Operation = Exclude<keyof ScopeSignal, keyof AbortSignal>
type BoundOperations = Partial<Record<Operation, unknown>>

const operation = /* @__PURE__ */ Symbol('scope operation')
type OwnedSignal = AbortSignal & { [operation]?: (key: Operation) => unknown }

// Use one hidden resolver per native signal. The shared getters bind only
// the methods the caller reads and keep detached calls tied to their owner.
class Scope implements ScopeRuntime {
  static #signalPrototype: object | undefined
  #operations: BoundOperations | undefined
  readonly #controller = new AbortController()
  #observingStep = false
  #stepFailure: Left<any> | undefined
  #children: Set<Promise<Either<any, any>>> | undefined
  #recordedCleanupFailures: Rejected[] | undefined
  #readers: Set<StopReader> | undefined
  #opening = 0
  #drained: ReturnType<typeof Promise.withResolvers<void>> | undefined
  #lateFailures: Rejected[] | undefined
  #resources: AsyncDisposableStack | undefined
  #failure: Left<any> | undefined
  #closing = false
  #closePromise: Promise<Left<any> | undefined> | undefined
  #parentCleanup: (() => void) | undefined

  readonly signal = this.#controller.signal as ScopeSignal

  readonly trace: TraceNode | undefined

  constructor(parent?: AbortSignal, trace?: TraceNode) {
    this.trace = trace
    trace?.bind(this.signal)
    if (parent) {
      const onAbort = () => {
        try {
          const reason = parent.reason
          this.fail(left(aborted(reason)), reason)
        } catch (cause) {
          this.fail(toRejectedLeft(cause))
        }
      }
      if (parent.aborted) onAbort()
      else {
        parent.addEventListener('abort', onAbort, { once: true })
        this.#parentCleanup = () => parent.removeEventListener('abort', onAbort)
      }
    }
    Object.defineProperty(this.signal, operation, {
      value: this.#operation.bind(this),
    })
    Object.setPrototypeOf(
      this.signal,
      (Scope.#signalPrototype ??= Scope.#createPrototype()),
    )
  }

  static readonly #bind = {
    acquire: (scope: Scope) => scope.#acquireScopedResource.bind(scope),
    spawn: (scope: Scope) => scope.#spawnScopedTask.bind(scope),
    fork: (scope: Scope) => scope.#forkScopedTask.bind(scope),
    forkAll: (scope: Scope) => scope.#forkGroup.bind(scope, 'forkAll'),
    forkFirst: (scope: Scope) => scope.#forkGroup.bind(scope, 'forkFirst'),
    forkRace: (scope: Scope) => scope.#forkGroup.bind(scope, 'forkRace'),
    broadcast: (scope: Scope) => scope.#broadcast.bind(scope),
    select: (scope: Scope) => scope.#select.bind(scope),
    forkEach: (scope: Scope) => scope.#forkEachScopedTasks.bind(scope),
  } satisfies Record<Operation, (scope: Scope) => unknown>

  #operation(key: Operation) {
    if (!Object.hasOwn(Scope.#bind, key)) return undefined
    this.#operations ??= Object.create(null) as BoundOperations
    return (this.#operations[key] ??= Scope.#bind[key](this))
  }

  static #createPrototype(): object {
    const prototype: object = Object.create(AbortSignal.prototype)
    for (const key of Object.keys(Scope.#bind) as Operation[]) {
      Object.defineProperty(prototype, key, {
        get(this: OwnedSignal) {
          return this[operation]?.(key)
        },
      })
    }
    return Object.freeze(prototype)
  }

  // oxlint-disable-next-line typescript/promise-function-async
  #broadcast(
    source: Parameters<typeof broadcast>[1],
    consumers: Parameters<typeof broadcast>[2],
    options: Parameters<typeof broadcast>[3],
  ) {
    return this.#startScopedTask(
      // oxlint-disable-next-line typescript/promise-function-async
      (child: ScopeSignal) => broadcast(child, source, consumers, options),
      this.trace?.child('broadcast'),
    ).promise
  }

  fail(
    nextFailure: Left<any>,
    reason = nextFailure.error,
    cleanupFailures: readonly Rejected[] = NO_CLEANUP_FAILURES,
    cause?: number,
  ): void {
    if (this.#failure !== undefined || this.#closing) return
    this.#failure = nextFailure
    this.trace?.cancel(nextFailure, cause)
    if (cleanupFailures.length > 0)
      (this.#recordedCleanupFailures ??= []).push(...cleanupFailures)
    if (this.#observingStep) this.#queueStepFailure(nextFailure)
    if (!this.signal.aborted) this.#controller.abort(reason)
  }

  #queueStepFailure(primary: Left<any>): void {
    queueMicrotask(() => {
      this.#stepFailure = primary
    })
  }

  #finishStep = <T>(value: T): T | Left<any> => {
    this.#observingStep = false
    return this.#stepFailure ?? value
  }

  #acquireScopedResource(
    factory: (signal: ScopeSignal) => unknown,
    release?: ResourceRelease,
  ): AcquisitionIterator {
    if (typeof factory !== 'function') {
      return new AcquisitionIterator(this, () =>
        toRejectedLeft(
          new TypeError('signal.acquire() requires a resource factory'),
        ),
      )
    }
    if (release !== undefined && typeof release !== 'function') {
      return new AcquisitionIterator(this, () =>
        toRejectedLeft(
          new TypeError('signal.acquire() release must be a function'),
        ),
      )
    }
    return new AcquisitionIterator(this, factory, release)
  }

  #stopReaders = (): void => {
    for (const stop of this.#readers ?? []) void stop(this.signal.reason)
  }

  #trackReader(stop: StopReader): boolean {
    if (this.#closing || this.signal.aborted) return false
    if (!this.#readers?.size)
      this.signal.addEventListener('abort', this.#stopReaders, { once: true })
    ;(this.#readers ??= new Set()).add(stop)
    return true
  }

  #untrackReader(stop: StopReader, errors?: Rejected[]): void {
    this.#readers?.delete(stop)
    if (!this.#readers?.size)
      this.signal.removeEventListener('abort', this.#stopReaders)
    if (errors?.length) (this.#lateFailures ??= []).push(...errors)
  }

  #select<const S extends { [K in keyof S]: SelectSource }>(sources: S) {
    return selectSources(sources, {
      trace: this.trace,
      start: this.#trackReader.bind(this),
      finish: this.#untrackReader.bind(this),
      fail: (cause) => {
        this.fail(toRejectedLeft(cause))
      },
    })
  }

  // The driver must join next() even if cancellation wins. Order its
  // settlement reaction against a single failure microtask, without
  // retaining a Promise.race reaction for every yield in a long-lived scope.
  // oxlint-disable-next-line typescript/promise-function-async
  waitForStep<T>(pending: Promise<T>): Promise<T | Left<any>> {
    this.#observingStep = true
    const step = Promise.resolve(pending).then(this.#finishStep<T>)
    if (this.#failure) this.#queueStepFailure(this.#failure)
    return step
  }

  abort = (reason?: unknown, cause?: number) => {
    // A group loser or stopped worker has no separate parent signal.
    // Interrupt its generator step as well as notifying pending I/O.
    if (!this.#closing)
      this.fail(left(aborted(reason)), reason, undefined, cause)
    else if (!this.signal.aborted) {
      this.trace?.cancel(left(aborted(reason)), cause)
      this.#controller.abort(reason)
    }
  }

  // oxlint-disable-next-line typescript/promise-function-async
  close() {
    if (this.#closePromise) return this.#closePromise
    this.#closing = true
    try {
      this.#parentCleanup?.()
    } catch (cause) {
      this.appendCleanupFailures([rejected(cause)])
    }
    this.#parentCleanup = undefined
    // Keep the await boundary without allocating a fresh close promise
    // when no child, acquisition, reader or resource needs to unwind.
    if (
      !this.#children?.size &&
      !this.#opening &&
      !this.#readers?.size &&
      !this.#resources &&
      !this.#lateFailures &&
      !this.#failure
    )
      return CLOSED
    this.#closePromise = this.#closeScope()
    return this.#closePromise
  }

  beginAcquisition() {
    if (this.#closing) return false
    this.#opening++
    return true
  }

  endAcquisition() {
    if (--this.#opening === 0) this.#drained?.resolve()
  }

  registerResource(
    resource: unknown,
    release?: ResourceRelease,
    acquisition?: TraceNode,
  ) {
    this.#resources ??= new AsyncDisposableStack()
    if (acquisition) acquisition.register(this.#resources, resource, release)
    else if (release === undefined) this.#resources.use(resource as Disposable)
    else this.#resources.adopt(resource, release)
  }

  appendCleanupFailures(cleanupFailures: readonly Rejected[]) {
    if (cleanupFailures.length === 0) return
    if (this.#closing) {
      ;(this.#lateFailures ??= []).push(...cleanupFailures)
      return
    }
    if (this.#failure === undefined) {
      const cleanupFailure = leftFromCleanupFailures(cleanupFailures)
      if (cleanupFailure !== undefined)
        this.fail(cleanupFailure, undefined, cleanupFailures)
      return
    }
    this.#failure = withSuppressed(this.#failure, cleanupFailures)
    this.#recordedCleanupFailures ??= []
    this.#recordedCleanupFailures.push(...cleanupFailures)
  }

  currentFailure() {
    return this.#failure
  }

  currentCleanupFailures() {
    return this.#recordedCleanupFailures ?? NO_CLEANUP_FAILURES
  }

  async #closeScope(): Promise<Left<any> | undefined> {
    if (
      (this.#children?.size || this.#opening || this.#readers?.size) &&
      !this.signal.aborted
    ) {
      this.trace?.cancel()
      this.#controller.abort(new DOMException('Scope closed', 'AbortError'))
    }

    // Snapshot ordinary children before awaiting other teardown. forkEach
    // owns and joins its own workers in input order through its reader.
    const pending = this.#children?.size
      ? Promise.allSettled(this.#children)
      : undefined
    if (this.#opening) {
      this.#drained = Promise.withResolvers<void>()
      await this.#drained.promise
    }
    if (this.#readers?.size) {
      await Promise.all(
        Array.from(
          this.#readers,
          async (stop) => await stop(this.signal.reason),
        ),
      )
    }
    let cleanupFailures: Rejected[] | undefined
    if (pending) {
      const childFailures = cleanupFailuresFromSettledChildren(await pending)
      if (childFailures.length > 0) cleanupFailures = childFailures
    }

    if (this.#lateFailures?.length) {
      ;(cleanupFailures ??= []).push(...this.#lateFailures)
    }

    if (this.#resources !== undefined) {
      try {
        await this.#resources.disposeAsync()
      } catch (cause) {
        const resourceFailures = cleanupFailuresFromDispose(cause)
        if (cleanupFailures === undefined) cleanupFailures = resourceFailures
        else cleanupFailures.push(...resourceFailures)
      }
    }

    if (cleanupFailures === undefined) return this.#failure
    this.#recordedCleanupFailures ??= []
    this.#recordedCleanupFailures.push(...cleanupFailures)
    return leftFromCleanupFailures(cleanupFailures, this.#failure)
  }

  async *#spawnScopedTask<E, A>(
    task: ScopeTask<E, A>,
  ): AsyncGenerator<Left<Aborted>, SpawnedTask<E, A>> {
    if (this.#closing || this.signal.aborted)
      return yield* left(aborted(this.signal.reason))
    const trace = this.trace?.child('spawn')
    const outcome = this.#startScopedTask(task, trace).promise.then(
      (result) => {
        try {
          if (result._tag === 'Left')
            this.fail(result, undefined, undefined, trace?.ended)
          return result
        } catch (cause) {
          const failure = toRejectedLeft(cause)
          this.fail(failure)
          return failure
        }
      },
    )
    // oxlint-disable-next-line typescript/promise-function-async
    return { join: () => outcome }
  }

  // oxlint-disable-next-line typescript/promise-function-async
  #forkScopedTask<E, A>(task: ScopeTask<E, A>): Promise<Exit<E, A>> {
    return this.#startScopedTask(task, this.trace?.child('fork')).promise
  }

  // oxlint-disable-next-line typescript/promise-function-async
  #forkGroup(
    mode: 'forkAll' | 'forkFirst' | 'forkRace',
    tasks: readonly ScopeTask<any, any>[],
  ): Promise<Exit<any, any>> {
    if (this.#failure !== undefined)
      return Promise.resolve(left(aborted(this.signal.reason)))
    let length: number
    try {
      length = tasks.length
    } catch (cause) {
      return Promise.resolve(toRejectedLeft(cause))
    }
    if (length === 0) {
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
    let remaining = length
    let settled = false
    return new Promise((resolve) => {
      for (let index = 0; index < length; index++) {
        let handle: ScopedTaskHandle<any, any>
        try {
          handle = this.#startScopedTask(
            tasks[index]!,
            this.trace?.child(mode, index),
          )
        } catch (cause) {
          // A getter can fail after earlier siblings have started. Join
          // those siblings before reporting the launch failure.
          settled = true
          void abortAndCollectScopedTasks(handles, cause).then((cleanup) =>
            resolve(withSuppressed(toRejectedLeft(cause), cleanup)),
          )
          return
        }
        handles[index] = handle
        void handle.promise.then((result) => {
          if (settled) return
          const winner = handles[index]?.trace?.ended
          handles[index] = undefined
          // A task can return a proxied outcome. A getter failure here
          // must settle the group rather than reject an unobserved callback.
          let failure: Left<unknown> | undefined
          let payload: unknown
          try {
            if (result._tag === 'Left') {
              failure = result
              payload = result.error
            } else {
              payload = result.value
            }
          } catch (cause) {
            failure = toRejectedLeft(cause)
            payload = failure.error
          }
          if (
            (mode === 'forkAll' && !failure) ||
            (mode === 'forkFirst' && failure)
          ) {
            collected ??= []
            collected[index] = payload
            if (--remaining > 0) return
            settled = true
            if (mode === 'forkAll') resolve(right(collected))
            else resolve(left(collected))
            return
          }

          settled = true
          void abortAndCollectScopedTasks(
            handles,
            failure ? payload : siblingSettled(),
            winner,
          ).then((cleanup) => {
            // A parent abort already owns the outcome. The task handles have
            // reported their late cleanup failures to this scope as they settled.
            const interrupted = this.currentFailure()
            if (interrupted) {
              resolve(left(aborted(this.signal.reason)))
              return
            }
            const final = failure
              ? withSuppressed(failure, cleanup)
              : (leftFromCleanupFailures(cleanup) ?? result)
            resolve(final)
          })
        })
      }
    })
  }

  #forkEachScopedTasks<Input, E, A>(
    items: Iterable<Input> | AsyncIterable<Input>,
    options: ForkEachOptions,
    task: ForkEachTask<Input, E, A>,
  ): ForkEachIterator<Input, E, A> {
    let concurrency: number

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
      this.#untrackReader(close)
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
      pump()
    }

    const startTask = (item: Input, index: number): void => {
      const handle = this.#startScopedTask(
        task,
        this.trace?.child('forkEach', index),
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

      if (!this.#trackReader(close)) {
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
      completions.length = 0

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
      if (primary !== undefined) this.fail(primary, reason)

      // Map insertion order is input order. Once closed, completion
      // callbacks no longer remove handles while teardown joins them.
      const pending: Promise<Exit<E, A>>[] = []
      for (const handle of active.values()) {
        handle.abort(reason)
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
      cleanupFailures.push(...cleanupFailuresFromSettledChildren(settled))
      if (sourcePullFailure !== undefined)
        cleanupFailures.push(sourcePullFailure)
      const sourceCloseFailure = await sourceClose
      if (sourceCloseFailure !== undefined)
        cleanupFailures.push(sourceCloseFailure)

      active.clear()
      finish()

      if (this.#closing || this.currentFailure() !== undefined) {
        this.appendCleanupFailures(cleanupFailures)
      } else {
        const cleanupFailure = leftFromCleanupFailures(cleanupFailures)
        if (cleanupFailure !== undefined)
          this.fail(cleanupFailure, reason, cleanupFailures)
      }
    }
    const iterator: ForkEachIterator<Input, E, A> = {
      [Symbol.asyncIterator]() {
        return this
      },
      // oxlint-disable-next-line typescript/promise-function-async
      next() {
        start()

        const completion = completions.shift()
        if (completion !== undefined) {
          maybeFinish()
          pump()
          return Promise.resolve({ done: false as const, value: completion })
        }
        if (finished || closed) return Promise.resolve(done)

        const waiter =
          Promise.withResolvers<IteratorResult<Completion, undefined>>()
        waiters.push(waiter)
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
      this.fail(toRejectedLeft(cause))
      return iterator
    }
    if (!Number.isSafeInteger(concurrency) || concurrency <= 0) {
      finished = true
      this.fail(
        toRejectedLeft(
          new TypeError(
            'signal.forkEach() concurrency must be a positive safe integer',
          ),
        ),
      )
    }
    return iterator
  }

  #startScopedTask<E, A>(
    task: ScopeTask<E, A> | ForkEachTask<any, E, A>,
    trace: TraceNode | undefined,
    trackChild = true,
    item?: unknown,
    index = -1,
  ): ScopedTaskHandle<E, A> {
    if (this.#closing) {
      const result = left(aborted(this.signal.reason)) as Exit<E, A>
      trace?.end(result)
      return {
        promise: Promise.resolve(result),
        abort: () => {},
      }
    }

    const childScope = new Scope(this.signal, trace)
    const existing = childScope.currentFailure()
    if (existing !== undefined) {
      trace?.end(existing)
      return {
        promise: Promise.resolve(existing as Exit<E, A>),
        abort: childScope.abort,
      }
    }

    const childPromise = runScopedTask(childScope, task, item, index)

    if (trackChild) {
      this.#children ??= new Set()
      this.#children.add(childPromise)
      void childPromise.then(
        (result) => {
          this.#recordLateCleanupFailures(result)
          this.#untrackScopedTask(childPromise)
        },
        (cause) => {
          this.#recordLateCleanupFailures(toRejectedLeft(cause))
          this.#untrackScopedTask(childPromise)
        },
      )
    }

    if (trace) return { promise: childPromise, abort: childScope.abort, trace }
    return {
      promise: childPromise,
      abort: childScope.abort,
    }
  }

  #recordLateCleanupFailures(result: Either<any, any>): void {
    if (this.#closing) return

    const currentFailure = this.#failure
    if (currentFailure === undefined) return

    try {
      if (result._tag === 'Left')
        this.appendCleanupFailures(cleanupFailuresFromError(result.error))
    } catch (cause) {
      this.appendCleanupFailures([rejected(cause)])
    }
  }

  #untrackScopedTask(childPromise: Promise<Either<any, any>>): void {
    this.#children?.delete(childPromise)
    if (this.#children?.size === 0) this.#children = undefined
  }
}

async function closeForkEachSource(
  source: Iterator<unknown, unknown> | AsyncIterator<unknown, unknown>,
  reason: unknown,
): Promise<Rejected | undefined> {
  try {
    const closed = await source.return?.(reason)
    if (closed?.value instanceof StreamCloseFailure)
      return rejected(closed.value.error.cause)
  } catch (cause) {
    return rejected(cause)
  }
  return undefined
}

async function abortAndCollectScopedTasks(
  handles: readonly (ScopedTaskHandle<any, any> | undefined)[],
  reason: unknown,
  cause?: number,
): Promise<readonly Rejected[]> {
  const promises: Promise<Exit<any, any>>[] = []
  for (const handle of handles) {
    if (handle === undefined) continue

    handle.abort(reason, cause)
    promises.push(handle.promise)
  }

  if (promises.length === 0) return []
  return cleanupFailuresFromSettledChildren(await Promise.allSettled(promises))
}

// Combine domain errors before adding ExitError. A failed cleanup can suppress
// any primary from the body, including a spawned failure or returned Left.
type GeneratorErrors<Eff, Ret> = InferE<Eff> | InferE<Ret>

/** Run an async generator with child ownership, cancellation and joined cleanup.
 * Even a body with no yields can fail during selection or scope teardown.
 */
export function scoped<Eff extends Either<any, any>, Ret>(
  body: ScopeBody<Eff, Ret>,
): Promise<Exit<ScopeDomainError<GeneratorErrors<Eff, Ret>>, OutcomeValue<Ret>>>
export function scoped<Eff extends Either<any, any>, Ret>(
  parent: AbortSignal,
  body: ScopeBody<Eff, Ret>,
): Promise<Exit<ScopeDomainError<GeneratorErrors<Eff, Ret>>, OutcomeValue<Ret>>>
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
  try {
    const parent = typeof parentOrBody === 'function' ? undefined : parentOrBody
    const scope = new Scope(parent, traceOf(parent)?.child('scoped'))
    return runScoped(run, scope)
  } catch (cause) {
    return Promise.resolve(toRejectedLeft(cause))
  }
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
): Promise<
  Exit<Timeout | ScopeDomainError<GeneratorErrors<Eff, Ret>>, OutcomeValue<Ret>>
> {
  try {
    const { ms, signal } = options
    const invalid = checkDelay(ms)
    if (invalid) return Promise.resolve(invalid)
    const trace = traceOf(signal)?.child('deadline')
    const cancelled = signal?.aborted
    if (cancelled || ms === 0) {
      const failure = cancelled
        ? left(aborted(signal.reason))
        : left({ _tag: 'Timeout', ms })
      trace?.cancel(failure)
      trace?.end(failure)
      return Promise.resolve(failure)
    }
    return runScoped(body, new Scope(signal, trace), ms)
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
): Promise<
  Exit<ScopeDomainError<GeneratorErrors<Eff, Ret>>, OutcomeValue<Ret>>
> {
  let trace: TraceNode | undefined
  let cause: number | undefined
  try {
    const { attempts, on, backoffMs = 0, signal } = options
    if (!Number.isSafeInteger(attempts) || attempts < 1)
      return toRejectedLeft(
        new RangeError('Expected a positive safe integer number of attempts'),
      )
    const invalid = checkDelay(backoffMs)
    if (invalid) return invalid
    const tags: readonly string[] = on
    trace = traceOf(signal)?.child('retry')
    for (let n = 1; ; n++) {
      if (signal?.aborted) break
      const attempt = trace?.child('attempt', n, cause)
      const result = await runScoped(body, new Scope(signal, attempt))
      cause = attempt?.ended
      if (result._tag === 'Right' || n === attempts) {
        trace?.end(result, cause)
        return result
      }
      const tag = domainTag(result.error)
      if (tag === undefined || !tags.includes(tag)) {
        trace?.end(result, cause)
        return result
      }
      if (signal?.aborted) break
      if (backoffMs) {
        const wait = trace?.child('backoff', undefined, cause)
        await pause(backoffMs, signal)
        wait?.end(signal?.aborted ? left(aborted(signal.reason)) : undefined)
        cause = wait?.ended
      }
    }
    const failure = left(aborted(signal.reason))
    trace?.cancel(failure)
    trace?.end(failure)
    return failure
  } catch (cause) {
    const failure = toRejectedLeft(cause)
    trace?.end(failure)
    return failure
  }
}
