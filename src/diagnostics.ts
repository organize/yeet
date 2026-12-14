import {
  context,
  type TraceNode,
  type Branch,
  type SourceState,
} from './trace-context.ts'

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
  | 'broadcast.consumer'
  | 'broadcast.producer'
  | 'select'
  | 'select.source'
  | 'acquire'
  | 'release'

type Indexed = 'attempt' | 'forkEach' | 'forkAll' | 'forkFirst' | 'forkRace'
type Named = 'broadcast.consumer' | 'select.source'
type Metadata<K> = K extends Indexed
  ? { readonly index: number; readonly name?: never }
  : K extends Named
    ? { readonly name: string; readonly index?: never }
    : { readonly name?: never; readonly index?: never }

type ActivePhase = 'start' | 'cancel' | 'closing'
type Phase = ActivePhase | 'success' | 'failure' | 'unknown'
type Transition<K extends TraceKind, P extends Phase> = Readonly<{
  id: number
  at: number
  operation: number
  parent: number | null
  kind: K
  phase: P
  cause?: number
  tag?: string
}> &
  Metadata<K>

/** IDs are local to one recording. Times are milliseconds since creation.
 * `operation` points to the start event, `parent` to the owner's start,
 * and `cause` to an earlier event. IDs remain stable across history eviction.
 * Narrow by kind for a required worker index, attempt number or stream name.
 */
export type TraceEvent = {
  [K in TraceKind]: Transition<K, Phase>
}[TraceKind]

type Progress<K> = K extends 'broadcast.consumer'
  ? {
      state: 'consuming' | 'retired' | 'closing' | 'cancelled'
      lag: number
      maxLag: number
    }
  : K extends 'broadcast.producer'
    ? { state: 'pulling' | 'blocked' | 'closing' | 'cancelled'; maxLag: number }
    : K extends 'select.source'
      ? { state: 'waiting' | 'ready' | 'consuming' | 'closing' | 'cancelled' }
      : { state: 'running' | 'closing' | 'cancelled' }

/** Latest transition and elapsed time for one open operation. Stream state
 * is sampled at inspection time without retaining individual items.
 */
export type PendingOperation = {
  [K in TraceKind]: Transition<K, ActivePhase> &
    Readonly<Progress<K> & { elapsedMs: number }>
}[TraceKind]

/** A JSON-safe view. Retained events are chronological. `dropped` counts
 * earlier events omitted from this snapshot, including in streaming mode.
 */
export type TraceSnapshot = {
  readonly at: number
  readonly events: readonly TraceEvent[]
  readonly dropped: number
  readonly pending: readonly PendingOperation[]
}

/** Pass the signal to scoped, deadline or retry. Inspect at any time. */
export type Trace = {
  readonly signal: AbortSignal
  /** Inspect only live work, independent of the history size. */
  readonly pending: () => readonly PendingOperation[]
  /** Copy retained history and live work at the same instant. */
  readonly snapshot: () => TraceSnapshot
}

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
 * Omit capacity for full history or set zero to stream without retaining history.
 */
export function createTrace(
  options: {
    /** Maximum retained events. Invalid limits disable history. */
    readonly capacity?: number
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
  let capacity = Infinity
  try {
    const limit = options.capacity
    if (limit !== undefined)
      capacity = Number.isSafeInteger(limit) && limit >= 0 ? limit : 0
  } catch {
    capacity = 0
  }
  const recording = new Recording(capacity, observer)
  new Operation(recording).bind(signal)
  return {
    signal,
    pending: () => recording.pending(),
    snapshot: () => recording.snapshot(),
  }
}

class Recording {
  readonly #events: TraceEvent[] = []
  readonly #active = new Map<number, Operation>()
  readonly #observer: ((event: TraceEvent) => void) | undefined
  readonly #capacity: number
  readonly #start = performance.now()
  count = 0

  constructor(
    capacity: number,
    observer: ((event: TraceEvent) => void) | undefined,
  ) {
    this.#capacity = capacity
    this.#observer = observer
  }

  now() {
    return performance.now() - this.#start
  }

  append(event: TraceEvent, node: Operation) {
    const events = this.#events
    if (events.length < this.#capacity) events.push(event)
    else if (this.#capacity) events[this.count % this.#capacity] = event
    this.count++
    if (event.phase === 'start') this.#active.set(event.operation, node)
    else if (event.phase !== 'cancel' && event.phase !== 'closing')
      this.#active.delete(event.operation)
    if (this.#observer) notify(this.#observer, event)
  }

  pending(at = this.now()) {
    return Array.from(this.#active.values(), (node) => node.inspect(at))
  }

  snapshot(): TraceSnapshot {
    const at = this.now()
    const events = this.#events
    const dropped = this.count - events.length
    const split = dropped && events.length ? this.count % events.length : 0
    return {
      at,
      dropped,
      events: split
        ? events.slice(split).concat(events.slice(0, split))
        : events.slice(),
      pending: this.pending(at),
    }
  }
}

type StreamView =
  | { kind: 'broadcast.consumer'; name: string; maxLag: number; branch: Branch }
  | { kind: 'broadcast.producer'; maxLag: number; blocked: () => boolean }
  | { kind: 'select.source'; name: string; read: () => SourceState }

type EventFields = { -readonly [K in keyof TraceEvent]: TraceEvent[K] }

class Operation implements TraceNode {
  readonly #recording: Recording
  readonly #parent: Operation | undefined
  readonly #kind: TraceKind
  readonly #index: number | undefined
  #stream: StreamView | undefined
  #branches: ((index: number) => StreamView) | undefined
  #latest: TraceEvent | undefined
  #started = 0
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
    stream?: StreamView,
  ) {
    this.#recording = recording
    this.#parent = parent
    this.#stream = stream
    this.#kind = stream?.kind ?? kind
    this.#index = index
    this.#id = parent ? recording.count + 1 : 0
    if (parent) this.#emit('start', cause)
  }

  inspect(at: number): PendingOperation {
    const event = this.#latest!
    const live = { ...event, elapsedMs: at - this.#started }
    const state =
      event.phase === 'closing'
        ? 'closing'
        : event.phase === 'cancel'
          ? 'cancelled'
          : undefined
    const stream = this.#stream
    if (stream?.kind === 'broadcast.consumer') {
      const { branch, maxLag } = stream
      return {
        ...live,
        state: state ?? (branch.active ? 'consuming' : 'retired'),
        lag: branch.active ? branch.queue.length - branch.head : 0,
        maxLag,
      } as PendingOperation
    }
    if (stream?.kind === 'broadcast.producer')
      return {
        ...live,
        state: state ?? (stream.blocked() ? 'blocked' : 'pulling'),
        maxLag: stream.maxLag,
      } as PendingOperation
    if (stream?.kind === 'select.source')
      return { ...live, state: state ?? stream.read() } as PendingOperation
    return { ...live, state: state ?? 'running' } as PendingOperation
  }

  // Broadcast delegates to forkAll. Give those very same children semantic
  // identities before the first event, without another layer of scopes.
  broadcast(
    keys: readonly PropertyKey[],
    branches: readonly Branch[],
    maxLag: number,
    blocked: () => boolean,
  ) {
    this.#branches = (index) =>
      index === keys.length
        ? { kind: 'broadcast.producer', maxLag, blocked }
        : {
            kind: 'broadcast.consumer',
            name: String(keys[index]),
            maxLag,
            branch: branches[index]!,
          }
  }

  source(key: PropertyKey, read: () => SourceState) {
    return new Operation(
      this.#recording,
      this,
      'select.source',
      undefined,
      undefined,
      { kind: 'select.source', name: String(key), read },
    )
  }

  #emit(phase: Phase, cause?: number, tag?: string) {
    const id = this.#recording.count + 1
    const at = this.#recording.now()
    const operation = this.#id
    const parent = this.#parent ? this.#parent.#id || null : null
    const kind = this.#kind
    const index = this.#index
    // Indexed workers dominate long streams. Allocate their frequent records
    // at final size rather than extending every event after construction.
    let event: EventFields
    if (index !== undefined && tag === undefined) {
      event =
        cause === undefined
          ? { id, at, operation, parent, kind, phase, index }
          : { id, at, operation, parent, kind, phase, index, cause }
    } else {
      const entry: EventFields = {
        id,
        at,
        operation,
        parent,
        kind,
        phase,
      }
      if (index !== undefined) entry.index = index
      if (this.#stream && 'name' in this.#stream) entry.name = this.#stream.name
      if (cause !== undefined) entry.cause = cause
      if (tag !== undefined) entry.tag = tag
      event = entry
    }
    const transition = Object.freeze(event) as TraceEvent
    if (phase === 'start') this.#started = at
    if (phase !== 'start' && phase !== 'closing' && phase !== 'cancel') {
      this.#latest = undefined
      this.#stream = undefined
      this.#branches = undefined
    } else this.#latest = transition
    this.#recording.append(transition, this)
    return id
  }

  child(kind: TraceKind, index?: number, cause?: number) {
    if (kind === 'forkAll' && this.#branches && index !== undefined) {
      const stream = this.#branches(index)
      return new Operation(
        this.#recording,
        this,
        stream.kind,
        undefined,
        cause,
        stream,
      )
    }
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
    `#${e.operation} ${e.kind}${e.name === undefined ? '' : `[${JSON.stringify(e.name)}]`}${e.index === undefined ? '' : `[${e.index}]`}`
  const lines = snapshot.events.map((e) => {
    const parent = e.phase === 'start' && e.parent ? ` under #${e.parent}` : ''
    const cause = e.cause ? ` ← #${e.cause}` : ''
    const tag = e.tag ? ` ${JSON.stringify(e.tag)}` : ''
    const name = e.phase === 'start' ? label(e) : `#${e.id}  ${label(e)}`
    return `${e.at.toFixed(2)}ms  ${name} ${e.phase}${tag}${parent}${cause}`
  })
  if (snapshot.dropped)
    lines.unshift(`${snapshot.dropped} earlier events omitted`)
  lines.push(`Pending (${snapshot.pending.length})`)
  for (const entry of snapshot.pending) {
    const detail =
      entry.kind === 'broadcast.consumer'
        ? ` · lag ${entry.lag}/${entry.maxLag}`
        : entry.kind === 'broadcast.producer' && entry.state === 'blocked'
          ? ` · maxLag ${entry.maxLag}`
          : ''
    lines.push(
      `  ${label(entry)} · ${entry.state}${detail} · ${entry.elapsedMs.toFixed(2)}ms`,
    )
  }
  return lines.join('\n')
}
