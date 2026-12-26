import type { CleanupOf, Forwarded, Outcome, InferA, InferE } from './either.ts'

import { capture, toRejectedLeft, type Rejected } from './async.ts'
import { delegable, type OutcomePromise } from './outcome-promise.ts'

type Reserved = 'Rejected' | 'Aborted' | 'Suppressed'
export type DomainTag<E> = E extends { readonly _tag: infer K extends string }
  ? string extends K
    ? never
    : Exclude<K, Reserved>
  : never

export function domainTag(error: unknown): string | undefined {
  if (
    (typeof error !== 'object' && typeof error !== 'function') ||
    error === null ||
    !('_tag' in error)
  )
    return
  const tag = error._tag
  if (
    typeof tag === 'string' &&
    tag !== 'Rejected' &&
    tag !== 'Aborted' &&
    tag !== 'Suppressed'
  )
    return tag
  return undefined
}

type AnyOutcome = Outcome<unknown, unknown>
type Input = AnyOutcome | PromiseLike<AnyOutcome>
type Handlers<E> = {
  [K in DomainTag<E>]?: (error: E & { readonly _tag: K }) => Input
}
// Unknown absorbs every other error in a union. An annotation on a
// delegated input can therefore erase even a worker's own failure tags.
type CheckHandlers<E, Keys extends PropertyKey> = [Keys] extends [DomainTag<E>]
  ? unknown
  : unknown extends E
    ? {
        readonly 'Cannot infer recovery tags from unknown. Check delegated outcomes or use a generic E in Either<E, A>.': never
      }
    : string extends Extract<E, { _tag: string }>['_tag']
      ? {
          readonly 'Cannot infer recovery tags from string. Preserve literal _tag values with as const.': never
        }
      : Record<Exclude<Keys, DomainTag<E>>, never>

type Handled<H> = {
  [K in keyof H]-?: H[K] extends (...args: never[]) => unknown ? K : never
}[keyof H]
// A caller can choose between different handler maps at runtime. Only
// shared keys are guaranteed, but every branch can contribute outcomes.
type Result<H> = H extends unknown
  ? ReturnType<Extract<H[keyof H], (...args: never[]) => unknown>>
  : never

type Recovered<T, H> = Forwarded<
  | Exclude<InferE<T>, { readonly _tag: Handled<H> }>
  | InferE<Result<H>>
  | Rejected,
  InferA<T> | InferA<Result<H>>,
  CleanupOf<Awaited<T | Result<H>>>
>

// A handler may be skipped or throw before returning its promise.
type Recovery<T, H, R extends AnyOutcome = Recovered<T, H>> = [T] extends [
  PromiseLike<unknown>,
]
  ? OutcomePromise<R>
  : [Extract<T | Result<H>, PromiseLike<unknown>>] extends [never]
    ? R
    : R | OutcomePromise<R>

type MapOfHandlers = Record<string, ((error: unknown) => Input) | undefined>

/**
 * Handle selected domain tags. Unhandled errors and successes pass through.
 * Cancellation, defects and suppressed failures remain visible to the caller.
 * Keep the error parameter of a delegated `Either<E, A>` generic when
 * extracting a helper. Widening it to `unknown` erases the recoverable tags.
 *
 * @param outcome - Live outcome or promise of one.
 * @param handlers - Map each recoverable tag to a function returning a replacement outcome.
 *
 * @example
 * ```ts
 * const lookup = left({ _tag: "Missing" })
 * const result = recover(lookup, { Missing: () => right("guest") })
 * ```
 */
export function recover<T extends Input, H extends Handlers<InferE<T>>>(
  outcome: T,
  handlers: H & NoInfer<CheckHandlers<InferE<T>, keyof H>>,
): Recovery<T, H>
export function recover(outcome: Input, handlers: MapOfHandlers): Input {
  try {
    if ('then' in outcome) return delegable(recoverPending(outcome, handlers))
    const result = dispatch(outcome, handlers)
    return 'then' in result ? capture(result) : result
  } catch (cause) {
    return toRejectedLeft(cause)
  }
}

function dispatch(outcome: AnyOutcome, handlers: MapOfHandlers): Input {
  if (outcome._tag === 'Right') return outcome
  const tag = domainTag(outcome.error)
  if (tag === undefined || !Object.hasOwn(handlers, tag)) return outcome
  return handlers[tag]?.(outcome.error) ?? outcome
}

async function recoverPending(
  outcome: PromiseLike<AnyOutcome>,
  handlers: MapOfHandlers,
): Promise<AnyOutcome> {
  try {
    return await dispatch(await outcome, handlers)
  } catch (cause) {
    return toRejectedLeft(cause)
  }
}
