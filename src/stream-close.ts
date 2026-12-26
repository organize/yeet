import type { CleanupFailed, Rejected, Suppressed } from './async.ts'
import type { StreamReadError } from './stream.ts'

import { Left } from './either.ts'

// IteratorClose discards the return value on a bare break. Owners that
// explicitly join a reader can still account for its release failure.
// Distinguish this from a user generator returning a Left as ordinary data.
/**
 * Mark a reader cleanup failure so an owner can distinguish it from a
 * user generator returning a Left as data.
 *
 * @param error - Read error raised by the close operation.
 *
 * @example
 * ```ts
 * const result = await consume(lines(new Response("a")), { each: console.log })
 * ```
 */
export class StreamCloseFailure extends Left<
  | StreamReadError
  | CleanupFailed<Rejected>
  | Suppressed<StreamReadError, Rejected>
> {
  get cause(): unknown {
    const error = this.error
    if (error._tag === 'StreamReadError') return error.cause
    return (
      error._tag === 'CleanupFailed' ? error.failures : error.suppressed
    )[0].cause.cause
  }
}

// A source can yield inside finally. Keep returning through enclosing
// finalizers without pulling another item. Only a suspended close needs
// this extra async frame. Preserve the receiver and the original arguments.
export async function drainSource<T>(
  source: Iterator<T, unknown> | AsyncIterator<T, unknown>,
  ...args: [] | [unknown]
): Promise<IteratorResult<T> | undefined> {
  let step
  do {
    step = await source.return?.(...args)
  } while (step && !step.done)
  return step
}
