/**
 * Wait for shutdown, including a signal that has already fired. Use this
 * only when cancellation is the event the operation is waiting for.
 *
 * @param signal - Signal owned by the caller.
 *
 * @example
 * ```ts
 * const request = new AbortController()
 * const stopped = untilAborted(request.signal)
 * request.abort()
 * await stopped
 * ```
 */
export function untilAborted(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => resolve(), { once: true })
  })
}
