import type { PlainReturn, ScopedStep } from './iteration.ts'
import type { ResourceStack, VoidRelease } from './scope-resource.ts'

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
  Cursor,
  delegable,
  withObserver,
  type OutcomePromise,
} from './outcome-promise.ts'
import {
  NO_CLEANUP_FAILURES,
  recordReleaseOutcome,
  appendChildCleanup,
  cleanupFailuresFromDispose,
  isShutdown,
  cleanupFailuresFromOutcome,
  cleanupFailuresFromSettledChildren,
  leftFromCleanupFailures,
  withSuppressed,
} from './scope-cleanup.ts'
import { forkGroup } from './scope-group.ts'
import { runScoped, runScopedTask, type ScopeBody } from './scope-task.ts'
import { forkEach } from './scope-workers.ts'
import { selectSources } from './select.ts'
import { traceOf, type TraceNode } from './trace-context.ts'

const CLOSED = /* @__PURE__ */ Promise.resolve(undefined)
export type ScopedTaskHandle<E, A> = {
  readonly promise: Promise<Exit<E, A>>
  readonly scope: Scope | undefined
}

// Keep each delivery separate even when two children return the same Left.
// A ticket holds only cleanup, never a successful value or a child scope.
type Ticket = { pending: Set<Ticket>; errors: readonly Rejected[] }

/**
 * Observe a fork by awaiting it, delegating it or requesting its native
 * promise. Until then the scope is responsible for undelivered cleanup.
 *
 * @param outcome - The child's one shared exit.
 * @example
 * ```ts
 * await scoped(async function* (s) {
 *   const job = s.fork(() => right(42))
 *   return yield* job
 * })
 * ```
 */
class Fork<E, A> {
  readonly #outcome: Promise<Exit<E, A>>
  #claim: true | Ticket | undefined

  constructor(outcome: Promise<Exit<E, A>>) {
    this.#outcome = outcome
  }

  static settle<E, A>(
    handle: Fork<E, A>,
    operations: BoundOperations,
    result: Exit<E, A>,
  ) {
    if (handle.#claim) return
    const errors: Rejected[] = []
    appendChildCleanup(errors, result)
    if (!errors.length) return
    const pending = (operations.unread ??= new Set())
    handle.#claim = { pending, errors }
    pending.add(handle.#claim)
  }

  join() {
    this.#take()
    return delegable(this.#outcome)
  }

  #take() {
    const claim = this.#claim
    if (claim && claim !== true) claim.pending.delete(claim)
    this.#claim = true
  }

  // Native await bypasses Promise.prototype.then on a native promise.
  // This handle must see the handoff even if the child has already closed.
  // oxlint-disable-next-line unicorn/no-thenable
  then<T = Exit<E, A>, U = never>(
    resolve?: ((value: Exit<E, A>) => T | PromiseLike<T>) | null,
    reject?: ((reason: unknown) => U | PromiseLike<U>) | null,
  ) {
    this.#take()
    return this.#outcome.then(resolve, reject)
  }

  [Symbol.asyncIterator]() {
    this.#take()
    return new Cursor(this.#outcome)
  }
}

type Callback = { value: unknown; release: VoidRelease }

type Child = Promise<Either<any, any>>
type StopReader = (reason: unknown) => Promise<void>

type Operation = Exclude<keyof ScopeSignal, keyof AbortSignal>
type BoundOperations = Record<Operation, unknown> & {
  unread: Set<Ticket> | undefined
}

const operation = /* @__PURE__ */ Symbol('scope operation')
type OwnedSignal = AbortSignal & { [operation]?: Scope }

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
  #stopReaders: (() => void) | undefined
  #observingStep = false
  #stepFailure: Left<any> | undefined
  #children: Child | Set<Child> | undefined
  #recordedCleanupFailures: unknown[] | undefined
  #readers: Set<StopReader> | undefined
  #opening = 0
  #drained: ReturnType<typeof Promise.withResolvers<void>> | undefined
  #lateFailures: Rejected[] | undefined
  #resources: ResourceStack | Callback[] | undefined
  #failure: Left<any> | undefined
  #closing: false | 'success' | 'failure' = false
  get closing(): boolean {
    return this.#closing !== false
  }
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
    Object.defineProperty(this.signal, operation, { value: this })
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
    fork: (scope: Scope) => scope.#forkScopedTask.bind(scope),
    forkAll: (scope: Scope) => scope.#group.bind(scope, 'forkAll'),
    forkFirst: (scope: Scope) => scope.#group.bind(scope, 'forkFirst'),
    forkRace: (scope: Scope) => scope.#group.bind(scope, 'forkRace'),
    broadcast: (scope: Scope) => scope.#broadcast.bind(scope),
    select: (scope: Scope) => selectSources.bind(null, scope),
    forkEach: (scope: Scope) => forkEach.bind(null, scope),
  } satisfies Record<Operation, (scope: Scope) => unknown>

  #operation(key: Operation) {
    const operations = (this.#operations ??= {
      fork: undefined,
      forkAll: undefined,
      forkFirst: undefined,
      forkRace: undefined,
      forkEach: undefined,
      broadcast: undefined,
      select: undefined,
      unread: undefined,
    })
    return (operations[key] ??= Scope.#bind[key](this))
  }

  static #createPrototype(): object {
    const prototype: object = Object.create(AbortSignal.prototype)
    for (const key of Object.keys(Scope.#bind) as Operation[]) {
      Object.defineProperty(prototype, key, {
        get(this: OwnedSignal) {
          const scope = this[operation]
          return scope && scope.#operation(key)
        },
      })
    }
    return Object.freeze(prototype)
  }

  #group(
    mode: Parameters<typeof forkGroup>[1],
    tasks: Parameters<typeof forkGroup>[2],
  ) {
    return this.#fork(forkGroup(this, mode, tasks))
  }

  #broadcast(
    source: Parameters<typeof broadcast>[1],
    consumers: Parameters<typeof broadcast>[2],
    options: Parameters<typeof broadcast>[3],
  ) {
    const trace = this.trace?.child('broadcast')
    return this.#fork(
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

  // Order cancellation against the driver's await without allocating a
  // second promise for every yield. An abort inside next() is already known.
  observe(): void {
    this.#observingStep = true
    if (this.#failure) this.#stepFailure = this.#failure
  }
  settled(): Left<any> | undefined {
    this.#observingStep = false
    return this.#stepFailure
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

  close(success = false): Promise<Left<any> | undefined> {
    if (this.#closePromise) return this.#closePromise
    this.#closing = success && !this.#failure ? 'success' : 'failure'
    try {
      if (this.#parent)
        this.#parent.removeEventListener('abort', this.#onParentAbort!)
    } catch (cause) {
      this.appendCleanupFailures([rejected(cause)])
    }
    this.#parent = undefined
    this.#onParentAbort = undefined
    const pending = this.#operations?.unread
    if (pending) {
      for (const ticket of pending)
        (this.#lateFailures ??= []).push(...ticket.errors)
      pending.clear()
    }
    // Keep the await boundary without allocating a fresh close promise
    // when no child, acquisition, reader or resource needs to unwind.
    if (
      !this.#children &&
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

  // Scopes with only ordinary callbacks can await them directly. The first
  // disposable, typed release or shared cache moves all earlier entries
  // onto the native stack in registration order. Never split the LIFO order.
  adopt(value: unknown, release: VoidRelease): void {
    const resources = (this.#resources ??= [])
    if (Array.isArray(resources)) resources.push({ value, release })
    else resources.adopt(value, release)
  }

  resourceStack(): ResourceStack {
    const resources = this.#resources
    if (resources && !Array.isArray(resources)) return resources
    const stack = new AsyncDisposableStack()
    if (resources)
      for (const { value, release } of resources) stack.adopt(value, release)
    return (this.#resources = stack)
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
      (this.#children || this.#opening || this.#readers?.size) &&
      !this.signal.aborted
    ) {
      this.trace?.cancel()
      this.#controller.abort(new DOMException('Scope closed', 'AbortError'))
    }

    // Snapshot ordinary children before awaiting other teardown. forkEach
    // owns and joins its own workers in input order through its reader.
    const pending = this.#children
      ? Promise.allSettled(
          this.#children instanceof Set ? this.#children : [this.#children],
        )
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
      const children = await pending
      const childFailures = cleanupFailuresFromSettledChildren(
        children,
        this.#closing === 'success' ? this.#failure : undefined,
      )
      if (childFailures.length > 0) cleanupFailures = childFailures
    }

    if (this.#lateFailures?.length) {
      ;(cleanupFailures ??= []).push(...this.#lateFailures)
    }

    const resources = this.#resources
    let returned: unknown[] | undefined
    if (resources) {
      try {
        if (Array.isArray(resources)) {
          let failed = false
          let failure: unknown
          while (resources.length) {
            const { value, release } = resources.pop()!
            try {
              await release(value)
            } catch (cause) {
              failure = failed ? new SuppressedError(cause, failure) : cause
              failed = true
            }
          }
          // Match the final await of disposeAsync below. Otherwise
          // turning on tracing could change the winner of a forkRace.
          await CLOSED
          if (failed) throw failure
        } else {
          resources.shared?.clear()
          await resources.disposeAsync()
        }
      } catch (cause) {
        const resourceFailures = cleanupFailuresFromDispose(cause)
        if (cleanupFailures === undefined) cleanupFailures = resourceFailures
        else cleanupFailures.push(...resourceFailures)
      }
      if (!Array.isArray(resources)) returned = resources.returnedFailures
    }

    if (!cleanupFailures && !returned) return this.#failure
    return this.#finishCleanup(cleanupFailures ?? [], returned)
  }

  #finishCleanup(
    cleanupFailures: unknown[],
    returned?: unknown[],
  ): Left<any> | undefined {
    // Native stack defects take precedence. Within each set, report
    // failures in acquisition order, matching SuppressedError unwinding.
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

  startDependent<E, A>(
    task: ScopeTask<E, A>,
  ): IteratorResult<Left<Aborted>, SpawnedTask<E, A>> {
    if (this.closing || this.signal.aborted)
      return { done: false, value: left(aborted(this.signal.reason)) }
    const trace = this.trace?.task('spawn', task)
    const { promise } = this.startScopedTask(task, trace)
    this.#trackScopedTask(promise)
    const outcome = delegable(
      promise.then(
        (result) => {
          this.#untrackScopedTask(promise)
          this.#recordLateCleanupFailures(result)
          try {
            if (result._tag === 'Left') {
              // A child can enter teardown before the parent's final step,
              // but publish its exit during the join. Keep that failure when
              // the body succeeded. Ignore cancellation from our own close.
              if (
                this.#closing === 'success' &&
                !this.#failure &&
                !isShutdown(result.error, this.signal.reason)
              )
                this.#failure = result
              else this.failDependent(result, trace?.ended)
            }
            return result
          } catch (cause) {
            const failure = toRejectedLeft(cause)
            this.failDependent(failure, trace?.ended)
            return failure
          }
        },
        (cause) => {
          this.#untrackScopedTask(promise)
          const failure = toRejectedLeft(cause)
          this.#recordLateCleanupFailures(failure)
          this.failDependent(failure, trace?.ended)
          return failure
        },
      ),
    )
    return { done: true, value: { join: () => outcome } }
  }

  #forkScopedTask<E, A>(task: ScopeTask<E, A>): Fork<E, A> {
    return this.#fork(
      this.startScopedTask(task, this.trace?.task('fork', task)).promise,
    )
  }

  startScopedTask<E, A>(
    task: ScopeTask<E, A> | ForkEachTask<any, E, A>,
    trace: TraceNode | undefined,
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

    return { promise: childPromise, scope: childScope }
  }

  #fork<E, A>(promise: Promise<Exit<E, A>>) {
    const handle = new Fork<E, A>(promise)
    this.#trackScopedTask(promise)
    void promise.then(
      (result) => {
        this.#untrackScopedTask(promise)
        // Close snapshots active children before awaiting any of them.
        // A group reports its own members through this single handoff.
        if (this.closing) return
        if (this.#failure) this.#recordLateCleanupFailures(result)
        else Fork.settle(handle, this.#operations!, result)
      },
      (cause) => {
        this.#untrackScopedTask(promise)
        this.#recordLateCleanupFailures(toRejectedLeft(cause))
      },
    )
    return handle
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

  // Most scopes have at most one outstanding child. Promote on overlap.
  #trackScopedTask(child: Child): void {
    const current = this.#children
    if (!current) this.#children = child
    else if (current instanceof Set) current.add(child)
    else this.#children = new Set<Child>().add(current).add(child)
  }

  #untrackScopedTask(child: Child): void {
    const current = this.#children
    if (current === child) this.#children = undefined
    else if (current instanceof Set) {
      current.delete(child)
      if (!current.size) this.#children = undefined
    }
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
 * const exit = await scoped(async function* () {
 *   const stack = yield* acquire(() => new DisposableStack())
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
 * const pending = scoped(parent.signal, async function* () {
 *   const stack = yield* acquire(() => new DisposableStack())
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
 * const result = await scoped(async function* () {
 *   const child = yield* spawn(() => right(3))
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
