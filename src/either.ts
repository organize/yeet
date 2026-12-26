import type { DirectError, Rejected } from './async.ts'
import type { Delegation } from './iteration.ts'

/** An ordinary refusal or success. No hidden release accompanies the failure. */
export type Either<E, A> = Left<E, never> | Right<A>

/** A live result that can forward cleanup from a scope or another owner. */
export type Outcome<E, A> = Left<E> | Right<A>

export type Forwarded<E, A, C> = [C] extends [never]
  ? Either<E, A>
  : Outcome<E, A>

// A live Left can carry cleanup by identity, independently of its payload.
// A broad annotation deliberately forgets the proof that a refusal is fresh.
export type CleanupOf<T> =
  T extends Left<unknown, never>
    ? never
    : T extends Left<unknown, infer C>
      ? C
      : Left<never> extends T
        ? unknown
        : never

/** A plain JSON-friendly fallback for native `Error` values. */
export type SerializedError = {
  readonly name: string
  readonly message: string
  readonly cause?: unknown
  readonly [key: string]: unknown
}

/** The JSON payload representation of a value. */
export type SerializedPayload<T> = T extends { toJSON(): infer J }
  ? J
  : T extends Error
    ? SerializedError
    : T

/** The JSON representation of a {@link Left}. */
export type SerializedLeft<out E> = {
  readonly _tag: 'Left'
  readonly error: E
}

/** The JSON representation of a {@link Right}. */
export type SerializedRight<out A> = {
  readonly _tag: 'Right'
  readonly value: A
}

type EmptyLeft = { readonly _tag: 'Left'; readonly error?: never }
type EmptyRight = { readonly _tag: 'Right'; readonly value?: never }

/** JSON omits the payload key when the branch carries undefined or void. */
export type SerializedEither<E, A> =
  | SerializedLeft<E>
  | SerializedRight<A>
  | (undefined extends E ? EmptyLeft : never)
  | (undefined extends A ? EmptyRight : never)

/**
 * Recognize a live Yeet outcome. Serialized envelopes remain plain data.
 *
 * @param value - Candidate outcome.
 *
 * @see {@link isSerializedEither}
 *
 * @example
 * ```ts
 * isOutcome(right(42)) // true
 * isOutcome({ _tag: "Right", value: 42 }) // false
 * ```
 */
export function isOutcome(value: unknown): value is Outcome<unknown, unknown> {
  if (typeof value !== 'object' || value === null) return false
  try {
    return value instanceof Left || value instanceof Right
  } catch {
    // A revoked proxy cannot answer a prototype check.
    return false
  }
}

type ToJSONLike = {
  toJSON(): unknown
}

type SerializedEitherCandidate = {
  readonly _tag?: unknown
  readonly error?: unknown
  readonly value?: unknown
}

/**
 * A single delegation of a failure. The first pull yields the original Left.
 *
 * @param left - Failure to propagate.
 *
 * @example
 * ```ts
 * either(function* () { return yield* left("closed") })
 * ```
 */
class LeftIterator<E, C> implements Iterator<Left<E, C>, never, unknown> {
  #left: Left<E, C> | undefined

  constructor(left: Left<E, C>) {
    this.#left = left
  }

  next(): IteratorResult<Left<E, C>, never> {
    const left = this.#left
    if (left === undefined) {
      return { done: true, value: undefined as never }
    }
    this.#left = undefined
    return { value: left, done: false }
  }

  return(value: never): IteratorReturnResult<never> {
    this.#left = undefined
    return { value, done: true }
  }

  throw(e: unknown): IteratorResult<Left<E, C>, never> {
    this.#left = undefined
    throw e
  }

  [Symbol.iterator](): Delegation & Iterator<Left<E, C>, never, unknown> {
    return this
  }
}

/**
 * The failure branch of an {@link Either}. Delegating it stops the flow.
 * Use `yield` to publish the failure as an item in a sequence.
 *
 * @typeParam E - Failure payload.
 * @typeParam C - Hidden cleanup provenance. A fresh `left()` uses `never`.
 *
 * @example
 * ```ts
 * const missing = new Left({ _tag: "Missing" } as const)
 * missing.error._tag
 * ```
 */
export class Left<out E, out C = unknown> {
  declare protected readonly cleanup?: C
  readonly _tag = 'Left' as const
  readonly error: E

  /**
   * Create a failure. The {@link left} helper also preserves literal tags.
   *
   * @param error - Failure to carry.
   *
   * @example
   * ```ts
   * new Left("missing")
   * ```
   */
  constructor(error: E) {
    this.error = error
  }

  /**
   * Delegate this failure to the enclosing generator. Each use gets its own iterator.
   *
   * @example
   * ```ts
   * either(function* () { return yield* left("missing") })
   * ```
   */
  [Symbol.iterator](): Delegation & Iterator<Left<E, C>, never, unknown> {
    return new LeftIterator(this)
  }

  get [Symbol.toStringTag]() {
    return 'Either.Left'
  }

  /**
   * Produce a plain envelope for JSON transport. Payloads with a `toJSON` method
   * supply their own representation.
   *
   * @see {@link fromJSON}
   *
   * @example
   * ```ts
   * left("missing").toJSON() // { _tag: "Left", error: "missing" }
   * ```
   */
  toJSON(): SerializedLeft<SerializedPayload<E>> {
    return { _tag: 'Left', error: toSerializedPayload(this.error) }
  }

  /**
   * Use the error for string conversion and `NaN` for numeric or default conversion.
   *
   * @param hint - Conversion requested by JavaScript.
   *
   * @example
   * ```ts
   * String(left("missing")) // "missing"
   * ```
   */
  [Symbol.toPrimitive](hint: 'string' | 'number' | 'default'): string | number {
    return hint === 'string' ? String(this.error) : Number.NaN
  }
}

/**
 * The success branch of an {@link Either}. Delegation delivers its value.
 *
 * @typeParam A - Success payload.
 *
 * @example
 * ```ts
 * const count = right(2)
 * count.value // 2
 * ```
 */
export interface Right<out A> {
  readonly _tag: 'Right'
  readonly value: A
  /**
   * Return the payload to `yield*` without emitting any items.
   *
   * @example
   * ```ts
   * either(function* () { return (yield* right(2)) + 1 })
   * ```
   */
  [Symbol.iterator](): Delegation & Iterator<never, A, unknown>
  readonly [Symbol.toStringTag]: string
  /**
   * Produce a plain envelope for JSON transport. Payloads with a `toJSON` method
   * supply their own representation.
   *
   * @see {@link fromJSON}
   *
   * @example
   * ```ts
   * right(42).toJSON() // { _tag: "Right", value: 42 }
   * ```
   */
  toJSON(): SerializedRight<SerializedPayload<A>>
  /**
   * Convert the payload to text for a string hint. Other hints return the payload,
   * which must be primitive for JavaScript coercion to succeed.
   *
   * @param hint - Conversion requested by JavaScript.
   *
   * @example
   * ```ts
   * String(right(42)) // "42"
   * ```
   */
  [Symbol.toPrimitive](hint: 'string' | 'number' | 'default'): string | A
}

// Only the iterator protocol sees next and done. Reuse the outcome itself.
/**
 * Create a success. The {@link right} helper constructs the same class.
 *
 * @param value - Payload to store without awaiting it.
 *
 * @example
 * ```ts
 * new Right(42).value // 42
 * ```
 */
export const Right: new <A>(value: A) => Right<A> = class Right<A> {
  readonly _tag = 'Right' as const
  readonly value: A

  constructor(value: A) {
    this.value = value
  }

  [Symbol.iterator](): Delegation & Iterator<never, A, unknown> {
    return this
  }

  // A Right never yields, so it can be its own completed iterator.
  get done(): true {
    return true
  }

  next(): IteratorReturnResult<A> {
    return this
  }

  get [Symbol.toStringTag]() {
    return 'Either.Right'
  }

  toJSON(): SerializedRight<SerializedPayload<A>> {
    return { _tag: 'Right', value: toSerializedPayload(this.value) }
  }

  [Symbol.toPrimitive](hint: 'string' | 'number' | 'default'): string | A {
    return hint === 'string' ? String(this.value) : this.value
  }
}

/**
 * Create a failure, preserving literal tags for narrowing and recovery.
 *
 * @param e - Failure payload.
 *
 * @example
 * ```ts
 * const denied = left({ _tag: "Denied", id: 7 })
 * denied.error._tag // "Denied"
 * ```
 */
export function left<const E>(e: E): Left<E, never> {
  return new Left(e)
}

/**
 * Wrap a success without awaiting promises or flattening nested outcomes.
 *
 * @param a - Value to store.
 *
 * @example
 * ```ts
 * const pending = Promise.resolve(7)
 * right(pending).value === pending // true
 * ```
 */
export function right<A>(a: A): Right<A> {
  return new Right(a)
}

/** Restore a tag-only envelope produced by JSON.stringify. */
export function fromJSON<T extends EmptyLeft | EmptyRight>(
  value: T,
): Either<
  Rejected | (T extends EmptyLeft ? undefined : never),
  T extends EmptyRight ? undefined : never
>
/**
 * Restore delegation to a trusted serialized outcome. An omitted payload becomes `undefined`.
 * For untrusted input use `eitherSchema` from `@big-time/yeet/schema`.
 *
 * @param value - Plain Left or Right envelope.
 *
 * @see {@link isSerializedEither}
 *
 * @example
 * ```ts
 * const count = fromJSON({ _tag: "Right", value: 7 })
 * ```
 */
export function fromJSON<E = never, A = never>(
  value: SerializedEither<E, A>,
): Either<E | Rejected, A>
export function fromJSON(
  value: SerializedEither<unknown, unknown>,
): Either<unknown, unknown> {
  try {
    return value._tag === 'Left'
      ? left(Object.hasOwn(value, 'error') ? value.error : undefined)
      : right(Object.hasOwn(value, 'value') ? value.value : undefined)
  } catch (cause) {
    return left({ _tag: 'Rejected', cause })
  }
}

/**
 * Check the tag and optional payload key, rejecting extra fields.
 * Validate the payload separately before relying on its contents.
 *
 * @param value - Unknown input.
 *
 * @see {@link fromJSON}
 *
 * @example
 * ```ts
 * isSerializedEither({ _tag: "Left", error: "offline" }) // true
 * ```
 */
export function isSerializedEither(
  value: unknown,
): value is SerializedEither<unknown, unknown> {
  try {
    if (!isSerializedEitherCandidate(value)) return false

    if (value._tag === 'Left') {
      return hasOnlySerializedKeys(value, 'error')
    }

    if (value._tag === 'Right') {
      return hasOnlySerializedKeys(value, 'value')
    }

    return false
  } catch {
    return false
  }
}

/**
 * Extracts the error type `E` from a `Left<E>` or a promise of it, or `never` for any other type.
 * @typeParam T - A type to inspect.
 */
export type InferE<T> =
  T extends PromiseLike<unknown> ? DirectError<Awaited<T>> : DirectError<T>

/**
 * Extracts the success type `A` from a `Right<A>` or a promise of it, or `never` for any other type.
 * @typeParam T - A type to inspect.
 */
export type InferA<T> =
  T extends PromiseLike<unknown> ? DirectValue<Awaited<T>> : DirectValue<T>
type DirectValue<T> = T extends Right<infer A> ? A : never

/**
 * Narrow an outcome to its failure branch.
 *
 * @param value - Live outcome to inspect.
 *
 * @example
 * ```ts
 * const results = [left("offline"), right(1)]
 * results.filter(isLeft).map(r => r.error)
 * ```
 */
export function isLeft<E, A, C>(
  value: Left<E, C> | Right<A>,
): value is Left<E, C> {
  try {
    return value._tag === 'Left'
  } catch {
    return false
  }
}

/**
 * Narrow an outcome to its success branch.
 *
 * @param value - Live outcome to inspect.
 *
 * @example
 * ```ts
 * const results = [left("offline"), right(1)]
 * results.filter(isRight).map(r => r.value)
 * ```
 */
export function isRight<E, A>(value: Outcome<E, A>): value is Right<A> {
  try {
    return value._tag === 'Right'
  } catch {
    return false
  }
}

/**
 * Get a display label for an outcome. Success yields `"Right"`. Failures use
 * the error tag when available, falling back to a string representation.
 *
 * @param outcome - Result to label for logs or diagnostics.
 *
 * @example
 * ```ts
 * outcomeTag(left({ _tag: "Busy" })) // "Busy"
 * ```
 */
export function outcomeTag(outcome: Outcome<unknown, unknown>): string {
  try {
    if (outcome._tag === 'Right') return 'Right'
    const { error } = outcome
    return String(
      typeof error === 'object' && error !== null && '_tag' in error
        ? error._tag
        : error,
    )
  } catch {
    return 'Left'
  }
}

function isError(value: unknown): value is Error {
  // The neutral build also runs on engines predating Error.isError.
  const errors: { isError?(value: unknown): boolean } = Error
  return errors.isError?.(value) ?? value instanceof Error
}

function toSerializedPayload<T>(
  value: T,
  seen?: WeakSet<object>,
): SerializedPayload<T> {
  if (hasToJSON(value)) return value.toJSON() as SerializedPayload<T>
  if (isError(value))
    return serializeError(
      value,
      seen ?? new WeakSet<object>(),
    ) as SerializedPayload<T>
  return value as SerializedPayload<T>
}

function serializeError(error: Error, seen: WeakSet<object>): SerializedError {
  const serialized: Record<string, unknown> = {
    name: error.name,
    message: error.message,
  }

  if (seen.has(error)) return serialized as SerializedError
  seen.add(error)

  const fields = error as unknown as Record<string, unknown>
  for (const key of Object.keys(error)) {
    if (key === 'stack') continue
    serialized[key] = toSerializedPayload(fields[key], seen)
  }

  if (
    'cause' in error &&
    error.cause !== undefined &&
    serialized['cause'] === undefined
  ) {
    serialized['cause'] = toSerializedPayload(error.cause, seen)
  }

  return serialized as SerializedError
}

function hasToJSON(value: unknown): value is ToJSONLike {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'toJSON' in value &&
    typeof value.toJSON === 'function'
  )
}

function hasOnlySerializedKeys(
  value: SerializedEitherCandidate,
  payloadKey: 'error' | 'value',
): boolean {
  const keys = Object.keys(value)
  return (
    keys.includes('_tag') &&
    (keys.length === 1 || (keys.length === 2 && keys.includes(payloadKey)))
  )
}

function isSerializedEitherCandidate(
  value: unknown,
): value is SerializedEitherCandidate {
  return typeof value === 'object' && value !== null
}
