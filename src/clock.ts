// Accept native and polyfilled Temporal.Duration without requiring a
// Temporal global or its ambient types in consumers.
export type Delay = number | { total(unit: 'millisecond'): number }

export function milliseconds(delay: Delay): number {
  return typeof delay === 'number' ? delay : delay.total('millisecond')
}

// Only controlled signals carry a clock. Ordinary scopes never create one.
const key: unique symbol = Symbol('Yeet clock')
export type Clock = {
  readonly now: number
  set(
    kind: 'deadline' | 'backoff' | 'sleep',
    ms: number,
    fire: () => void,
  ): () => void
}

export function clockOf(
  signal?: AbortSignal & { [key]?: Clock },
): Clock | undefined {
  try {
    return signal?.[key]
  } catch {
    return undefined
  }
}

export function bindClock(signal: AbortSignal, clock: Clock): void {
  Object.defineProperty(signal, key, { value: clock })
}

// Native timers keep their existing handle without allocating a wrapper.
type Timer = ReturnType<typeof setTimeout> | (() => void)

export function cancelTimer(handle: Timer): void {
  if (typeof handle === 'function') handle()
  else clearTimeout(handle)
}

export function timer(
  signal: AbortSignal | undefined,
  kind: 'deadline' | 'backoff',
  ms: number,
  fire: () => void,
): Timer {
  return clockOf(signal)?.set(kind, ms, fire) ?? setTimeout(fire, ms)
}
