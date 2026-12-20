import type { DirectError, Rejected } from './async.ts'
import type { Delegation } from './iteration.ts'

/**
 * A value that is either an error `Left<E>` or a success `Right<A>`.
 * @typeParam E - The error type.
 * @typeParam A - The success type.
 */
export type Either<E, A> = Left<E> | Right<A>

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

/** The JSON representation of an {@link Either}. */
export type SerializedEither<E, A> = SerializedLeft<E> | SerializedRight<A>

/** Recognize a live Yeet outcome. Serialized envelopes remain plain data. */
export function isEither(value: unknown): value is Either<unknown, unknown> {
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

class LeftIterator<E> implements Iterator<Left<E>, never, unknown> {
  #left: Left<E> | undefined

  constructor(left: Left<E>) {
    this.#left = left
  }

  next(): IteratorResult<Left<E>, never> {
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

  throw(e: unknown): IteratorResult<Left<E>, never> {
    this.#left = undefined
    throw e
  }

  [Symbol.iterator](): Delegation & Iterator<Left<E>, never, unknown> {
    return this
  }
}

/**
 * The error branch of an {@link Either}. Delegate with `yield*` to stop
 * a sequential flow. Use `yield` to publish an item in a sequence.
 *
 * @typeParam E - The error type.
 */
export class Left<out E> {
  readonly _tag = 'Left' as const
  readonly error: E

  constructor(error: E) {
    this.error = error
  }

  [Symbol.iterator](): Delegation & Iterator<Left<E>, never, unknown> {
    return new LeftIterator(this)
  }

  get [Symbol.toStringTag]() {
    return 'Either.Left'
  }

  toJSON(): SerializedLeft<SerializedPayload<E>> {
    return { _tag: 'Left', error: toSerializedPayload(this.error) }
  }

  [Symbol.toPrimitive](hint: 'string' | 'number' | 'default'): string | number {
    return hint === 'string' ? String(this.error) : Number.NaN
  }
}

/**
 * The success branch of an {@link Either}.
 *
 * @typeParam A - The success type.
 */
export interface Right<out A> {
  readonly _tag: 'Right'
  readonly value: A
  [Symbol.iterator](): Delegation & Iterator<never, A, unknown>
  readonly [Symbol.toStringTag]: string
  toJSON(): SerializedRight<SerializedPayload<A>>
  [Symbol.toPrimitive](hint: 'string' | 'number' | 'default'): string | A
}

// Only the iterator protocol sees next and done. Reuse the outcome itself.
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
 * Constructs a {@link Left} (error) value.
 * @param e - The error.
 */
export function left<const E>(e: E): Left<E> {
  return new Left(e)
}

/**
 * Constructs a {@link Right} (success) value.
 * @param a - The success value.
 */
export function right<A>(a: A): Right<A> {
  return new Right(a)
}

/**
 * Rehydrates a serialized {@link Either} into a {@link Left} or {@link Right}.
 *
 * Use {@link eitherSchema} when the input comes from an untrusted source.
 *
 * @param value - The serialized either value to rehydrate.
 */
export function fromJSON<E = never, A = never>(
  value: SerializedEither<E, A>,
): Either<E | Rejected, A> {
  try {
    return value._tag === 'Left' ? left(value.error) : right(value.value)
  } catch (cause) {
    return left({ _tag: 'Rejected', cause })
  }
}

/**
 * Checks whether an unknown value is exactly the serialized {@link Either}
 * envelope.
 *
 * This intentionally validates only the outer transport shape. Use
 * {@link eitherSchema} to validate nested payloads too.
 *
 * @param value - The unknown value to test.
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
 * Narrows an `Either<E, A>` to `Left<E>`.
 * @param value - The value to test.
 */
export function isLeft<E, A>(value: Either<E, A>): value is Left<E> {
  try {
    return value._tag === 'Left'
  } catch {
    return false
  }
}

/**
 * Narrows an `Either<E, A>` to `Right<A>`.
 * @param value - The value to test.
 */
export function isRight<E, A>(value: Either<E, A>): value is Right<A> {
  try {
    return value._tag === 'Right'
  } catch {
    return false
  }
}

/**
 * A display label for an outcome: "Right", the error's tag, or the error
 * converted to a string. Inspect the error itself for typed control flow.
 */
export function outcomeTag(outcome: Either<unknown, unknown>): string {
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

function toSerializedPayload<T>(
  value: T,
  seen?: WeakSet<object>,
): SerializedPayload<T> {
  if (hasToJSON(value)) return value.toJSON() as SerializedPayload<T>
  if (Error.isError(value))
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
    keys.length === 2 &&
    Object.prototype.hasOwnProperty.call(value, '_tag') &&
    Object.prototype.hasOwnProperty.call(value, payloadKey)
  )
}

function isSerializedEitherCandidate(
  value: unknown,
): value is SerializedEitherCandidate {
  return typeof value === 'object' && value !== null
}
