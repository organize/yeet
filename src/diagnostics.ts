import { context, type TraceNode } from './trace-context.ts'

/** Operations owned by a trace. Group members and workers carry an input index. */
export type TraceKind =
  | 'scoped'
  | 'deadline'
  | 'retry'
  | 'attempt'
  | 'backoff'
  | 'fork'
  | 'spawn'
  | 'forkEach'
  | 'forkAll'
  | 'forkFirst'
  | 'forkRace'
  | 'broadcast'
  | 'acquire'
  | 'release'

/** IDs are local to one recording. Times are milliseconds since creation.
 * `operation` points to the start event, `parent` to the owner's start,
 * and `cause` to an earlier event that explains this transition.
 */
export type TraceEvent = Readonly<{
  id: number
  at: number
  operation: number
  parent: number | null
  kind: TraceKind
  phase: 'start' | 'cancel' | 'closing' | 'success' | 'failure' | 'unknown'
  index?: number
  cause?: number
  tag?: string
}>

/** A point-in-time, JSON-safe copy. Pending entries are the latest transitions
 * of operations that have yet to settle, including those still unwinding.
 */
export type TraceSnapshot = {
  readonly at: number
  readonly events: readonly TraceEvent[]
  readonly pending: readonly TraceEvent[]
}

/** Pass the signal to scoped, deadline or retry. Inspect at any time. */
export type Trace = {
  readonly signal: AbortSignal
  readonly snapshot: () => TraceSnapshot
}

type Phase = TraceEvent['phase']

// Never invoke an application's error getters, toString or serialization hooks.
function field(value: unknown, key: string): unknown {
  try {
    if (value !== null && typeof value === 'object')
      return Object.getOwnPropertyDescriptor(value, key)?.value
  } catch {
    // Revoked proxies and opaque outcomes have no readable tag.
  }
  return undefined
}

function tagOf(result: unknown) {
  const tag = field(field(result, 'error'), '_tag')
  return typeof tag === 'string' ? tag : undefined
}

function notify(observer: (event: TraceEvent) => void, event: TraceEvent) {
  try {
    const returned: unknown = observer(event)
    if (returned !== undefined) void Promise.resolve(returned).catch(() => {})
  } catch {
    // A broken sink cannot interrupt cancellation or disposal.
  }
}

// Observe the original disposal promise alongside the native stack. Awaiting
// a wrapper here would insert extra turns and could change a forkRace winner.
function registerLease(
  stack: AsyncDisposableStack,
  resource: unknown,
  release: ((resource: any) => void | PromiseLike<void>) | undefined,
  start: () => Operation,
) {
  function observe(
    dispose: () => unknown,
    sync: boolean,
  ): void | Promise<void> {
    const operation = start()
    let returned = false
    try {
      const result = dispose()
      if (sync || result === undefined) {
        operation.end()
        returned = true
        return
      }
      const pending = Promise.resolve(result as PromiseLike<void>)
      void pending.then(
        () => operation.end(),
        () => operation.reject(),
      )
      returned = true
      return pending
    } finally {
      if (!returned) operation.reject()
    }
  }

  if (release) {
    stack.adopt(resource, (value): void | Promise<void> =>
      observe(() => release(value), false),
    )
    return
  }
  if (
    resource === null ||
    (typeof resource !== 'object' && typeof resource !== 'function')
  ) {
    stack.use(resource as Disposable)
    return
  }

  // Let the stack select and validate the disposer. Read each getter once,
  // bind the original receiver and ignore a sync disposer's return value.
  function method(key: symbol) {
    const dispose: unknown = Reflect.get(resource as object, key)
    if (typeof dispose !== 'function') return dispose
    return (): void | Promise<void> =>
      observe(
        () => Reflect.apply(dispose, resource, []),
        key === Symbol.dispose,
      )
  }
  stack.use({
    get [Symbol.asyncDispose]() {
      return method(Symbol.asyncDispose)
    },
    get [Symbol.dispose]() {
      return method(Symbol.dispose)
    },
  } as AsyncDisposable)
}

/** Record one operation tree or several related roots. The optional parent
 * signal retains control of cancellation. Events are immutable and delivered
 * synchronously in order. Observer exceptions and rejections are ignored.
 * Keep recordings short-lived because the trace retains its complete history.
 */
export function createTrace(
  options: {
    readonly signal?: AbortSignal
    readonly onEvent?: (event: TraceEvent) => void
  } = {},
): Trace {
  let signal: AbortSignal
  try {
    const parent = options.signal
    signal = AbortSignal.any(parent ? [parent] : [])
  } catch (cause) {
    // An unreadable parent cannot safely authorize running uncancelled.
    signal = AbortSignal.abort(cause)
  }
  let observer: typeof options.onEvent
  try {
    observer = options.onEvent
  } catch {
    // Treat a failing observer getter like a failing callback.
  }
  const root = new Operation({
    events: [],
    pending: new Map(),
    observer,
    start: performance.now(),
  })
  root.bind(signal)
  return { signal, snapshot: () => root.snapshot() }
}

type Recording = {
  events: TraceEvent[]
  pending: Map<number, TraceEvent>
  observer: ((event: TraceEvent) => void) | undefined
  start: number
}

// Each operation holds only its own state. The recorder retains plain events,
// never nodes, signals, resources or the outcomes used for causal links.
class Operation implements TraceNode {
  readonly #recording: Recording
  readonly #parent: Operation | undefined
  readonly #kind: TraceKind
  readonly #index: number | undefined
  readonly #id: number
  #origins: WeakMap<object, number | undefined> | undefined
  #cancellation: number | undefined
  #closing: number | undefined
  #releaseFailure: number | undefined
  ended: number | undefined

  constructor(
    recording: Recording,
    parent?: Operation,
    kind: TraceKind = 'scoped',
    index?: number,
    cause?: number,
  ) {
    this.#recording = recording
    this.#parent = parent
    this.#kind = kind
    this.#index = index
    this.#id = parent ? recording.events.length + 1 : 0
    if (parent) this.#emit('start', cause)
  }

  snapshot(): TraceSnapshot {
    const { events, pending, start } = this.#recording
    return {
      at: performance.now() - start,
      events: events.slice(),
      pending: [...pending.values()],
    }
  }

  #emit(phase: Phase, cause?: number, tag?: string) {
    const { events, pending, observer, start } = this.#recording
    const id = events.length + 1
    const at = performance.now() - start
    const operation = this.#id
    const parent = this.#parent ? this.#parent.#id || null : null
    const kind = this.#kind
    const index = this.#index
    // Indexed workers dominate long streams. Allocate their frequent records
    // at final size rather than extending every event after construction.
    let event: TraceEvent
    if (index !== undefined && tag === undefined) {
      event =
        cause === undefined
          ? { id, at, operation, parent, kind, phase, index }
          : { id, at, operation, parent, kind, phase, index, cause }
    } else {
      const entry: { -readonly [K in keyof TraceEvent]: TraceEvent[K] } = {
        id,
        at,
        operation,
        parent,
        kind,
        phase,
      }
      if (index !== undefined) entry.index = index
      if (cause !== undefined) entry.cause = cause
      if (tag !== undefined) entry.tag = tag
      event = entry
    }
    Object.freeze(event)
    events.push(event)
    if (phase === 'start' || phase === 'cancel' || phase === 'closing')
      pending.set(this.#id, event)
    else pending.delete(this.#id)
    if (observer) notify(observer, event)
    return id
  }

  child(kind: TraceKind, index?: number, cause?: number) {
    return new Operation(this.#recording, this, kind, index, cause)
  }

  bind(signal: AbortSignal) {
    Object.defineProperty(signal, context, { value: this })
  }

  #origin(result?: object) {
    return result && this.#origins?.get(result)
  }

  cancel(result?: object, from?: number) {
    // A retry can sit between an aborted parent and the active attempt.
    let ancestor = this.#parent
    while (ancestor && !ancestor.#cancellation) ancestor = ancestor.#parent
    this.#cancellation = this.#emit(
      'cancel',
      from ??
        this.#origin(result) ??
        (ancestor && ancestor.#cancellation) ??
        this.#closing,
      result ? tagOf(result) : 'ScopeClosed',
    )
  }

  close(result?: object) {
    this.#closing = this.#emit(
      'closing',
      this.#cancellation ?? this.#origin(result),
      tagOf(result),
    )
  }

  end(result?: object, from?: number) {
    const tag = field(result, '_tag')
    const phase =
      result === undefined || tag === 'Right'
        ? 'success'
        : tag === 'Left'
          ? 'failure'
          : 'unknown'
    this.ended = this.#emit(
      phase,
      from ??
        this.#cancellation ??
        this.#origin(result) ??
        this.#releaseFailure ??
        this.#closing,
      phase === 'failure' ? tagOf(result) : undefined,
    )
    const parent = this.#parent
    if (parent && parent.#id && result && typeof result === 'object') {
      // Reusing an outcome makes its source ambiguous unless a winner
      // was identified explicitly by spawn or a group.
      const origins = (parent.#origins ??= new WeakMap())
      origins.set(result, origins.has(result) ? undefined : this.ended)
    }
  }

  register(
    stack: AsyncDisposableStack,
    resource: unknown,
    release?: (resource: any) => void | PromiseLike<void>,
  ) {
    registerLease(stack, resource, release, () =>
      this.#parent!.child('release', undefined, this.ended),
    )
  }

  reject() {
    this.ended = this.#emit('failure', undefined, 'Rejected')
    if (this.#kind === 'release' && this.#parent)
      this.#parent.#releaseFailure ??= this.ended
  }
}

/** Render a chronological terminal timeline with ownership, causes and open work. */
export function formatTrace(snapshot: TraceSnapshot): string {
  const label = (e: TraceEvent) =>
    `#${e.operation} ${e.kind}${e.index === undefined ? '' : `[${e.index}]`}`
  const lines = snapshot.events.map((e) => {
    const parent = e.phase === 'start' && e.parent ? ` under #${e.parent}` : ''
    const cause = e.cause ? ` ← #${e.cause}` : ''
    const tag = e.tag ? ` ${JSON.stringify(e.tag)}` : ''
    const name = e.phase === 'start' ? label(e) : `#${e.id}  ${label(e)}`
    return `${e.at.toFixed(2)}ms  ${name} ${e.phase}${tag}${parent}${cause}`
  })
  lines.push(`Pending (${snapshot.pending.length})`)
  for (const entry of snapshot.pending) {
    const elapsed =
      snapshot.at - (snapshot.events[entry.operation - 1]?.at ?? entry.at)
    lines.push(
      `  ${label(entry)} · ${entry.phase === 'start' ? 'running' : entry.phase} · ${elapsed.toFixed(2)}ms`,
    )
  }
  return lines.join('\n')
}
