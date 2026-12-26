import type { PlainReturn } from './iteration.ts'
export type { OutcomePromise } from './outcome-promise.ts'
import { delegable, type OutcomePromise } from './outcome-promise.ts'
export { match } from './match.ts'
export { recover } from './recover.ts'
import type { CleanupOf, Forwarded, Outcome } from './either.ts'

import { toRejectedLeft, type DirectError, type Rejected } from './async.ts'
import { runAsync, runSync } from './generator.ts'

export { attempt } from './attempt.ts'
export { capture, type Rejected } from './async.ts'
export { ensure } from './guards.ts'
export {
  isOutcome,
  left,
  right,
  type Either,
  type Outcome,
  type InferA,
  type InferE,
} from './either.ts'

/**
 * Run sequential steps until a delegated Left stops the generator. Return a
 * plain value for success. Uncaught throws become `Rejected`.
 *
 * @param fn - Generator factory. Delegate outcomes with `yield*`.
 *
 * @example
 * ```ts
 * const result = either(function* () {
 *   const count = yield* right(2)
 *   return count * 3
 * }) // Right(6)
 * ```
 */
function either<Eff extends Outcome<any, any>, Ret>(
  fn: () => Generator<Eff, Ret> & PlainReturn<Ret>,
): Forwarded<Rejected | DirectError<Eff>, Ret, CleanupOf<Eff>>
/**
 * Run asynchronous steps and wait for generator cleanup. Uncaught throws
 * and rejections become `Rejected`. Use `scoped` for resources and child tasks.
 *
 * @param fn - Async generator factory returning a plain success value.
 *
 * @example
 * ```ts
 * const result = await either(async function* () {
 *   const url = yield* attempt(() => new URL("https://example.org"))
 *   return url.hostname
 * })
 * ```
 */
function either<Eff extends Outcome<any, any>, Ret>(
  fn: () => AsyncGenerator<Eff, Ret> & PlainReturn<Ret>,
): OutcomePromise<Forwarded<Rejected | DirectError<Eff>, Ret, CleanupOf<Eff>>>
function either(
  fn: () => Generator<Outcome<any, any>> | AsyncGenerator<Outcome<any, any>>,
): Outcome<unknown, unknown> | Promise<Outcome<unknown, unknown>> {
  return runEither(fn, true)
}

function runEither(
  fn: () => Generator<Outcome<any, any>> | AsyncGenerator<Outcome<any, any>>,
  decorate = false,
): Outcome<unknown, unknown> | Promise<Outcome<unknown, unknown>> {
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
/**
 * Sequence outcomes with `yield*`. The first delegated Left stops the flow.
 * Return the success value directly. Async generators produce an awaitable outcome.
 *
 * @param fn - Synchronous or asynchronous generator factory.
 *
 * @example
 * ```ts
 * const total = either(function* () {
 *   const price = yield* ensure(12, n => n > 0, () => "BadPrice")
 *   return price * 2
 * })
 * ```
 */
const eitherWithObserver: typeof either =
  /* @__PURE__ */ Object.defineProperties(either, {
    _async: { value: delegable },
    _observe: { value: runEither },
  })
export { eitherWithObserver as either }
