export { recover } from './recover.ts'
import type { Either, InferE } from './either.ts'

import { toRejectedLeft, type OutcomeValue, type Rejected } from './async.ts'
import { runAsync, runSync } from './generator.ts'

export { attempt } from './attempt.ts'
export { capture, type Rejected } from './async.ts'
export { ensure, ensureNotNull } from './guards.ts'
export { isEither, left, right, type Either } from './either.ts'

type Outcome<Eff, Ret> = Either<
  Rejected | InferE<Eff> | InferE<Ret>,
  OutcomeValue<Ret>
>

/**
 * Run sequential steps, stopping at the first delegated Left. Return an
 * ordinary value for success or an existing outcome to preserve its branch.
 * Uncaught throws become Rejected.
 */
export function either<Eff extends Either<any, any>, Ret>(
  fn: () => Generator<Eff, Ret>,
): Outcome<Eff, Ret>
/**
 * Run asynchronous steps and wait for generator cleanup. A returned
 * outcome keeps its branch. Uncaught throws and rejections become Rejected.
 */
export function either<Eff extends Either<any, any>, Ret>(
  fn: () => AsyncGenerator<Eff, Ret>,
): Promise<Outcome<Eff, Ret>>
export function either<Eff extends Either<any, any>, Ret>(
  fn: () => Generator<Eff, Ret> | AsyncGenerator<Eff, Ret>,
): Outcome<Eff, Ret> | Promise<Outcome<Eff, Ret>> {
  try {
    const gen = fn()
    return Symbol.asyncIterator in gen ? runAsync(gen) : runSync(gen)
  } catch (cause) {
    return toRejectedLeft(cause)
  }
}
