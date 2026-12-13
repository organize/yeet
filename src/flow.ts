export { recover } from './recover.ts'
import type { Either, InferE, Left } from './either.ts'

import { toRejectedLeft, raise, type Raise, type Rejected } from './async.ts'
import { runAsync, runSync } from './generator.ts'

export { attempt } from './attempt.ts'
export { raise, type Rejected } from './async.ts'
export { ensure, ensureNotNull } from './guards.ts'
export { left, right, type Either } from './either.ts'

type Outcome<Eff, Ret> = Either<
  Rejected | InferE<Eff> | InferE<Extract<Ret, Left<any>>>,
  Exclude<Ret, Left<any>>
>

/** Run sequential steps with typed early returns and rejection capture. */
export function either<Eff extends Either<any, any>, Ret>(
  fn: (raise: Raise) => Generator<Eff, Ret>,
): Outcome<Eff, Ret>
export function either<Eff extends Either<any, any>, Ret>(
  fn: (raise: Raise) => AsyncGenerator<Eff, Ret>,
): Promise<Outcome<Eff, Ret>>
export function either<Eff extends Either<any, any>, Ret>(
  fn: (raise: Raise) => Generator<Eff, Ret> | AsyncGenerator<Eff, Ret>,
): Outcome<Eff, Ret> | Promise<Outcome<Eff, Ret>> {
  try {
    const gen = fn(raise)
    return Symbol.asyncIterator in gen
      ? runAsync(gen).catch(toRejectedLeft)
      : runSync(gen)
  } catch (cause) {
    return toRejectedLeft(cause)
  }
}
