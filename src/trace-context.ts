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

export type TraceNode = {
  bind: (signal: AbortSignal) => void
  ended: number | undefined
  child: (kind: TraceKind, index?: number, cause?: number) => TraceNode
  cancel: (result?: object, cause?: number) => void
  close: (result?: object) => void
  end: (result?: object, cause?: number) => void
  register: (
    stack: AsyncDisposableStack,
    resource: unknown,
    release?: (resource: any) => void | PromiseLike<void>,
  ) => void
  reject: () => void
}
