import type { TraceKind } from './diagnostics.ts'

// Only traced signals carry a context. No ambient collector or signal registry.
export const context: unique symbol = /* @__PURE__ */ Symbol('Yeet trace')

export function traceOf(
  signal?: AbortSignal & { [context]?: TraceNode },
): TraceNode | undefined {
  try {
    return signal?.[context]
  } catch {
    // A foreign signal may proxy access to unknown keys.
    return undefined
  }
}

export type Branch = {
  readonly active: boolean
  readonly head: number
  readonly queue: readonly unknown[]
}
export type SourceState = 'waiting' | 'ready' | 'consuming'

export type IndexedKind =
  | 'resource.first'
  | 'resource.candidate'
  | 'attempt'
  | 'forkAll'
  | 'forkFirst'
  | 'forkEach'
  | 'forkRace'
type PlainKind = Exclude<
  TraceKind,
  IndexedKind | 'select.source' | 'broadcast.consumer' | 'broadcast.producer'
>

export type TraceNode = {
  broadcast: (
    keys: readonly PropertyKey[],
    branches: readonly Branch[],
    maxLag: number,
    blocked: () => boolean,
  ) => void
  source: (key: PropertyKey, read: () => SourceState) => TraceNode
  bind: (signal: AbortSignal) => void
  ended: number | undefined
  releaseFailure: number | undefined
  link(result: object, event: number): void
  task(
    kind: IndexedKind,
    task: object,
    index: number,
    key?: PropertyKey,
  ): TraceNode
  task(kind: PlainKind, task: object): TraceNode
  child(kind: IndexedKind, index: number, cause?: number): TraceNode
  child(kind: PlainKind, index?: undefined, cause?: number): TraceNode
  cancel: (result?: object, cause?: number) => void
  close: (result?: object) => void
  end: (result?: object, cause?: number) => void
  register: (
    stack: AsyncDisposableStack,
    resource: unknown,
    release?: (resource: any) => void | PromiseLike<void>,
  ) => void
  release: (callback: object) => TraceNode
  reject: () => void
}
