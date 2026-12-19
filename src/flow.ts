import type { PlainReturn } from './iteration.ts'
export type { OutcomePromise } from './outcome-promise.ts'
import { delegable, type OutcomePromise } from './outcome-promise.ts'
export { match } from './match.ts'
export { recover } from './recover.ts'
import type { Either } from './either.ts'

import { toRejectedLeft, type DirectError, type Rejected } from './async.ts'
import { runAsync, runSync } from './generator.ts'

export { attempt } from './attempt.ts'
export { capture, type Rejected } from './async.ts'
export { ensure } from './guards.ts'
export {
  isEither,
  isLeft,
  isRight,
  left,
  right,
  type Either,
  type InferA,
  type InferE,
} from './either.ts'

/**
 * Run sequential steps, stopping at the first delegated Left. Return an
 * ordinary value for success. Delegate an existing outcome with yield*.
 * Uncaught throws become Rejected.
 */
function either<Eff extends Either<any, any>, Ret>(
  fn: () => Generator<Eff, Ret> & PlainReturn<Ret>,
): Either<Rejected | DirectError<Eff>, Ret>
/**
 * Run asynchronous steps and wait for generator cleanup. Delegate
 * outcomes with yield*. Uncaught throws and rejections become Rejected.
 */
function either<Eff extends Either<any, any>, Ret>(
  fn: () => AsyncGenerator<Eff, Ret> & PlainReturn<Ret>,
): OutcomePromise<Either<Rejected | DirectError<Eff>, Ret>>
function either(
  fn: () => Generator<Either<any, any>> | AsyncGenerator<Either<any, any>>,
): Either<unknown, unknown> | Promise<Either<unknown, unknown>> {
  return runEither(fn, true)
}

function runEither(
  fn: () => Generator<Either<any, any>> | AsyncGenerator<Either<any, any>>,
  decorate = false,
): Either<unknown, unknown> | Promise<Either<unknown, unknown>> {
  try {
    const gen = fn()
    if (!(Symbol.asyncIterator in gen)) return runSync(gen)
    const result = runAsync(gen)
    return decorate ? delegable(result) : result
  } catch (cause) {
    return toRejectedLeft(cause)
  }
}

// Lowered async bodies already produce a native promise of a settled outcome.
// Keep the optimizer hook off the public TypeScript surface.
const eitherWithObserver: typeof either =
  /* @__PURE__ */ Object.defineProperties(either, {
    _async: { value: delegable },
    _observe: { value: runEither },
  })
export { eitherWithObserver as either }
