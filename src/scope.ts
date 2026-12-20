import type { PlainReturn, ScopedStep } from './iteration.ts'
import type { Pending } from './resource.ts'

import {
  type Aborted,
  type DirectError,
  type ScopedExit,
  type Exit,
  type ForkEachTask,
  type Rejected,
  type ScopeSignal,
  type ScopeTask,
  type SpawnedTask,
  aborted,
  rejected,
  toRejectedLeft,
} from './async.ts'
import { broadcast } from './broadcast.ts'
import { bindClock, clockOf } from './clock.ts'
import { type Either, type Left, left } from './either.ts'
import {
  delegable,
  withObserver,
  type OutcomePromise,
} from './outcome-promise.ts'
import {
  NO_CLEANUP_FAILURES,
  recordReleaseOutcome,
  cleanupFailuresFromDispose,
  cleanupFailuresFromOutcome,
  cleanupFailuresFromSettledChildren,
  leftFromCleanupFailures,
  withSuppressed,
} from './scope-cleanup.ts'
import { forkGroup } from './scope-group.ts'
import {
  acquireResource,
  acquireDependency,
  type ResourceStack,
} from './scope-resource.ts'
import { runScoped, runScopedTask, type ScopeBody } from './scope-task.ts'
import { forkEach } from './scope-workers.ts'
import { selectSources } from './select.ts'
import { traceOf, type TraceNode } from './trace-context.ts'

const CLOSED = /* @__PURE__ */ Promise.resolve(undefined)
export type ScopedTaskHandle<E, A> = {
  readonly promise: Promise<Exit<E, A>>
  readonly scope: Scope | undefined
}

type StopReader = (reason: unknown) => Promise<void>

type Operation = Exclude<keyof ScopeSignal, keyof AbortSignal>
type BoundOperations = Partial<Record<Operation, unknown>>

const operation = /* @__PURE__ */ Symbol('scope operation')
type OwnedSignal = AbortSignal & { [operation]?: (key: Operation) => unknown }

// Use one hidden resolver per native signal. The shared getters bind only
// the methods the caller reads and keep detached calls tied to their owner.
/**
 * Own the cancellation, child joins and release stack of one `scoped` call.
 *
 * @param parent - Optional source of cancellation.
 * @param trace - Optional diagnostic operation for this scope.
 *
 * @example
 * ```ts
 * await scoped(async function* (s) { return yield* s.fork(() => right(1)) })
 * ```
 */
export class Scope {
  static #signalPrototype: object | undefined
  #operations: BoundOperations | undefined
  readonly #controller = new AbortController()
  #finishStep: (<T>(value: T) => T | Left<any>) | undefined
  #stopReaders: (() => void) | undefined
  #observingStep = false
  #stepFailure: Left<any> | undefined
  #children: Set<Promise<Either<any, any>>> | undefined
  #recordedCleanupFailures: unknown[] | undefined
  #readers: Set<StopReader> | undefined
  #opening = 0
  #drained: ReturnType<typeof Promise.withResolvers<void>> | undefined
  #lateFailures: Rejected[] | undefined
  #resources: ResourceStack | undefined
  #failure: Left<any> | undefined
  closing = false
  #closePromise: Promise<Left<any> | undefined> | undefined
  #parent: AbortSignal | undefined
  #onParentAbort: (() => void) | undefined

  readonly signal = this.#controller.signal as ScopeSignal

  // The signal already carries the context for nested scopes. Untraced
  // scopes need neither a field nor an alternate constructor shape.
  get trace(): TraceNode | undefined {
    return traceOf(this.signal)
  }

  constructor(parent?: AbortSignal, trace?: TraceNode) {
    trace?.bind(this.signal)
    if (parent) {
      const clock = clockOf(parent)
      if (clock) bindClock(this.signal, clock)
      if (parent.aborted) this.#abortFrom(parent)
      else {
        this.#parent = parent
        this.#onParentAbort = this.#abortFrom.bind(this, parent)
        parent.addEventListener('abort', this.#onParentAbort, { once: true })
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

  #abortFrom(parent: AbortSignal) {
    try {
      const reason = parent.reason
      this.fail(left(aborted(reason)), reason)
    } catch (cause) {
      this.fail(toRejectedLeft(cause))
    }
  }

  static readonly #bind = {
    acquire: (scope: Scope) => acquireResource.bind(null, scope),
    spawn: (scope: Scope) => scope.#spawnScopedTask.bind(scope),
    fork: (scope: Scope) => scope.#forkScopedTask.bind(scope),
    forkAll: (scope: Scope) => forkGroup.bind(null, scope, 'forkAll'),
    forkFirst: (scope: Scope) => forkGroup.bind(null, scope, 'forkFirst'),
    forkRace: (scope: Scope) => forkGroup.bind(null, scope, 'forkRace'),
    broadcast: (scope: Scope) => scope.#broadcast.bind(scope),
    select: (scope: Scope) => selectSources.bind(null, scope),
    forkEach: (scope: Scope) => forkEach.bind(null, scope),
  } satisfies Record<Operation, (scope: Scope) => unknown>

  // Each shared opening can wait on different dependencies after an
  // await. Carry its place in the wait graph without ambient context.
  builderSignal(parent: Pending): ScopeSignal {
    const signal = AbortSignal.any([this.signal]) as ScopeSignal
    const clock = clockOf(this.signal)
    if (clock) bindClock(signal, clock)
    this.trace?.bind(signal)
    Object.defineProperty(signal, operation, {
      value: this.#operation.bind(this),
    })
    Object.setPrototypeOf(signal, Scope.#signalPrototype!)
    Object.defineProperty(signal, 'acquire', {
      value: acquireDependency.bind(null, this, parent),
    })
    return signal
  }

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

  #broadcast(
    source: Parameters<typeof broadcast>[1],
    consumers: Parameters<typeof broadcast>[2],
    options: Parameters<typeof broadcast>[3],
  ) {
    const trace = this.trace?.child('broadcast')
    return delegable(
      this.startScopedTask(
        (child: ScopeSignal) =>
          broadcast(child, source, consumers, options, trace),
        trace,
      ).promise,
    )
  }

  fail(
    nextFailure: Left<any>,
    reason: unknown = nextFailure.error,
    cleanupFailures: readonly Rejected[] = NO_CLEANUP_FAILURES,
    cause?: number,
  ): void {
    if (this.#failure !== undefined || this.closing) return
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

  #settleStep<T>(value: T): T | Left<any> {
    this.#observingStep = false
    return this.#stepFailure ?? value
  }

  trackReader(stop: StopReader): boolean {
    if (this.closing || this.signal.aborted) return false
    if (!this.#readers?.size) {
      this.#stopReaders ??= () => {
        for (const stop of this.#readers ?? []) void stop(this.signal.reason)
      }
      this.signal.addEventListener('abort', this.#stopReaders, { once: true })
    }
    ;(this.#readers ??= new Set()).add(stop)
    return true
  }

  untrackReader(stop: StopReader, errors?: Rejected[]): void {
    this.#readers?.delete(stop)
    if (this.#stopReaders && !this.#readers?.size)
      this.signal.removeEventListener('abort', this.#stopReaders)
    if (errors?.length) (this.#lateFailures ??= []).push(...errors)
  }

  // The driver must join next() even if cancellation wins. Order its
  // settlement reaction against a single failure microtask, without
  // retaining a Promise.race reaction for every yield in a long-lived scope.
  waitForStep<T>(pending: Promise<T>): Promise<T | Left<any>> {
    this.#observingStep = true
    const finish = (this.#finishStep ??= this.#settleStep.bind(this))
    const step = Promise.resolve(pending).then(finish<T>)
    if (this.#failure) this.#queueStepFailure(this.#failure)
    return step
  }

  abort(reason?: unknown, cause?: number): void {
    // A group loser or stopped worker has no separate parent signal.
    // Interrupt its generator step as well as notifying pending I/O.
    if (!this.closing)
      this.fail(left(aborted(reason)), reason, undefined, cause)
    else if (!this.signal.aborted) {
      this.trace?.cancel(left(aborted(reason)), cause)
      this.#controller.abort(reason)
    }
  }

  close(): Promise<Left<any> | undefined> {
    if (this.#closePromise) return this.#closePromise
    this.closing = true
    try {
      if (this.#parent)
        this.#parent.removeEventListener('abort', this.#onParentAbort!)
    } catch (cause) {
      this.appendCleanupFailures([rejected(cause)])
    }
    this.#parent = undefined
    this.#onParentAbort = undefined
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

  beginAcquisition(): boolean {
    if (this.closing) return false
    this.#opening++
    return true
  }

  endAcquisition(): void {
    if (--this.#opening === 0) this.#drained?.resolve()
  }

  resourceStack(): ResourceStack {
    return (this.#resources ??= new AsyncDisposableStack())
  }

  appendCleanupFailures(cleanupFailures: readonly Rejected[]): void {
    if (cleanupFailures.length === 0) return
    if (this.closing) {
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

  // The same child failure can arrive via its observer and a delegated
  // step. Keep each cleanup once, even through a resource builder.
  recordInterrupted(outcome: Left<unknown>): void {
    if (outcome === this.#failure) return
    const failures = cleanupFailuresFromOutcome(outcome, this.signal)
    if (!failures.length) return
    const recorded = this.#recordedCleanupFailures
    this.appendCleanupFailures(
      recorded
        ? failures.filter((error) => !recorded.includes(error))
        : failures,
    )
  }

  currentFailure(): Left<any> | undefined {
    return this.#failure
  }

  currentCleanupFailures(): readonly unknown[] {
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
    let cleanupFailures: unknown[] | undefined
    if (pending) {
      const childFailures = cleanupFailuresFromSettledChildren(await pending)
      if (childFailures.length > 0) cleanupFailures = childFailures
    }

    if (this.#lateFailures?.length) {
      ;(cleanupFailures ??= []).push(...this.#lateFailures)
    }

    if (this.#resources !== undefined) {
      try {
        this.#resources.shared?.clear()
        await this.#resources.disposeAsync()
      } catch (cause) {
        const resourceFailures = cleanupFailuresFromDispose(cause)
        if (cleanupFailures === undefined) cleanupFailures = resourceFailures
        else cleanupFailures.push(...resourceFailures)
      }
    }

    if (!cleanupFailures && !this.#resources?.returnedFailures)
      return this.#failure
    return this.#finishCleanup(cleanupFailures ?? [])
  }

  #finishCleanup(cleanupFailures: unknown[]): Left<any> | undefined {
    // Native stack defects take precedence. Within each set, report
    // failures in acquisition order, matching SuppressedError unwinding.
    const returned = this.#resources?.returnedFailures
    if (returned) {
      cleanupFailures.push(...returned.reverse())
    }
    this.#recordedCleanupFailures ??= []
    this.#recordedCleanupFailures.push(...cleanupFailures)
    const failure = leftFromCleanupFailures(cleanupFailures, this.#failure)
    // A thrown disposer and a thrown body can both produce Rejected.
    // An interrupted join needs to distinguish cleanup from a body error.
    if (failure && !this.#failure)
      recordReleaseOutcome(failure, cleanupFailures)
    return failure
  }

  // A dependent task can fail after its owner has handed out a resource.
  // Keep the failure boundary distinct from cancellation and local guards.
  failDependent(result: Left<unknown>, cause?: number): void {
    this.fail(result, undefined, undefined, cause)
  }

  async *#spawnScopedTask<E, A>(
    task: ScopeTask<E, A>,
  ): AsyncGenerator<Left<Aborted>, SpawnedTask<E, A>> {
    if (this.closing || this.signal.aborted)
      return yield* left(aborted(this.signal.reason))
    const trace = this.trace?.task('spawn', task)
    const outcome = delegable(
      this.startScopedTask(task, trace).promise.then((result) => {
        try {
          if (result._tag === 'Left') this.failDependent(result, trace?.ended)
          return result
        } catch (cause) {
          const failure = toRejectedLeft(cause)
          this.failDependent(failure, trace?.ended)
          return failure
        }
      }),
    )
    return { join: () => outcome }
  }

  #forkScopedTask<E, A>(task: ScopeTask<E, A>): OutcomePromise<Exit<E, A>> {
    return delegable(
      this.startScopedTask(task, this.trace?.task('fork', task)).promise,
    )
  }

  startScopedTask<E, A>(
    task: ScopeTask<E, A> | ForkEachTask<any, E, A>,
    trace: TraceNode | undefined,
    trackChild = true,
    item?: unknown,
    index = -1,
  ): ScopedTaskHandle<E, A> {
    if (this.closing) {
      const result = left(aborted(this.signal.reason)) as Exit<E, A>
      trace?.end(result)
      return {
        promise: Promise.resolve(result),
        scope: undefined,
      }
    }

    const childScope = new Scope(this.signal, trace)
    const existing = childScope.currentFailure()
    if (existing !== undefined) {
      trace?.end(existing)
      return {
        promise: Promise.resolve(existing as Exit<E, A>),
        scope: childScope,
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

    return { promise: childPromise, scope: childScope }
  }

  #recordLateCleanupFailures(result: Either<any, any>): void {
    if (this.closing) return

    const currentFailure = this.#failure
    if (currentFailure === undefined) return

    try {
      if (result._tag === 'Left')
        this.appendCleanupFailures(cleanupFailuresFromOutcome(result))
    } catch (cause) {
      this.appendCleanupFailures([rejected(cause)])
    }
  }

  #untrackScopedTask(childPromise: Promise<Either<any, any>>): void {
    this.#children?.delete(childPromise)
    if (this.#children?.size === 0) this.#children = undefined
  }
}

/**
 * Run a generator that owns children and resources. The exit is available
 * after unfinished children stop, all children join and cleanup runs in
 * reverse order. Cleanup can turn success into failure.
 *
 * @param body - Async generator receiving the scope’s cancellation signal.
 *
 * @example
 * ```ts
 * const exit = await scoped(async function* (s) {
 *   const stack = yield* s.acquire(() => new DisposableStack())
 *   stack.defer(() => console.log("closed"))
 *   return 42
 * })
 * ```
 */
function scoped<Eff extends ScopedStep, Ret>(
  body: ScopeBody<Eff, Ret> & PlainReturn<Ret>,
): OutcomePromise<ScopedExit<DirectError<Eff>, Ret>>
/**
 * Link a scope to external cancellation. Aborting the parent requests
 * shutdown. Work that ignores cancellation can delay the exit.
 *
 * @param parent - Signal whose cancellation stops this scope.
 * @param body - Async generator receiving the scope’s cancellation signal.
 *
 * @example
 * ```ts
 * const parent = new AbortController()
 * const pending = scoped(parent.signal, async function* (s) {
 *   const stack = yield* s.acquire(() => new DisposableStack())
 *   stack.defer(() => console.log("closed"))
 *   return 42
 * })
 * parent.abort("closed")
 * const exit = await pending
 * ```
 */
function scoped<Eff extends ScopedStep, Ret>(
  parent: AbortSignal,
  body: ScopeBody<Eff, Ret> & PlainReturn<Ret>,
): OutcomePromise<ScopedExit<DirectError<Eff>, Ret>>
function scoped<Eff extends ScopedStep, Ret>(
  parentOrBody: AbortSignal | ScopeBody<Eff, Ret>,
  body?: ScopeBody<Eff, Ret>,
): Promise<Either<any, any>> {
  return delegable(runScope(parentOrBody, body))
}

/**
 * Own child tasks and resources for one async generator. The result includes
 * failures from the body, children and cleanup.
 *
 * @param parent - Optional first argument linking cancellation to another signal.
 * @param body - Async generator receiving the owner signal.
 *
 * @example
 * ```ts
 * const result = await scoped(async function* (s) {
 *   const child = yield* s.spawn(() => right(3))
 *   return yield* child.join()
 * })
 * ```
 */
const scopedWithObserver: typeof scoped = /* @__PURE__ */ withObserver(
  scoped,
  runScope,
)
export { scopedWithObserver as scoped }

function runScope<Eff extends ScopedStep, Ret>(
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
    const scope = new Scope(parent, traceOf(parent)?.task('scoped', run))
    return runScoped(run, scope)
  } catch (cause) {
    return Promise.resolve(toRejectedLeft(cause))
  }
}
