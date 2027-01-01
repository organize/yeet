import type { AsyncSequence } from './iteration.ts'

import {
  type PrimaryError,
  type Aborted,
  aborted,
  rejected,
  cleanupFailed,
  suppressed,
  type CleanupCause,
  type Suppressed,
  type CleanupFailed,
  type Rejected,
} from './async.ts'
import {
  delegable,
  withObserver,
  type DelegablePromise,
} from './delegable-promise.ts'
import { type Either, Left, Right, left, right } from './either.ts'
import { runAsync, runSync } from './generator.ts'
import { Suspension } from './request.ts'
import { isCancellation, withSuppressed } from './scope-cleanup.ts'
import { drainSource, StreamCloseFailure } from './stream-close.ts'

export type ByteSource =
  | Request
  | Response
  | Blob
  | ArrayBuffer
  | ArrayBufferView
  | ReadableStream<unknown>
  | AsyncSequence<unknown>

export type StreamSource<T> = ReadableStream<T> | AsyncSequence<T>

export type StreamReadError = {
  readonly _tag: 'StreamReadError'
  readonly cause: unknown
}

export type StreamExternalError = {
  readonly _tag: 'StreamExternalError'
  readonly cause: unknown
}

export type StreamConsumerError = {
  readonly _tag: 'StreamConsumerError'
  readonly cause: unknown
}

export type StreamTooLarge = {
  readonly _tag: 'StreamTooLarge'
  readonly maxBytes: number
  readonly bytesRead: number
}

export type TextTooLarge = {
  readonly _tag: 'TextTooLarge'
  readonly maxChars: number
  readonly chars: number
}

export type LineTooLarge = {
  readonly _tag: 'LineTooLarge'
  readonly maxBytes: number
  readonly bytesRead: number
}

export type InvalidChunk = {
  readonly _tag: 'InvalidChunk'
  readonly chunk: unknown
}

export type DecodeError = {
  readonly _tag: 'DecodeError'
  readonly encoding: string
  readonly cause: unknown
}

export type ParseError = {
  readonly _tag: 'ParseError'
  readonly format: 'json' | 'ndjson' | 'sse'
  readonly cause: unknown
}

/** Source and consumer errors, including any incidents from closing the stream. */
export type DrainError<E = never> =
  | Aborted
  | StreamError
  | E
  | ([Extract<E, CleanupFailed>] extends [never]
      ? never
      : CleanupFailed<Rejected | CleanupCause<E>>)
  | Suppressed<
      PrimaryError<E | StreamError | Aborted>,
      Rejected | CleanupCause<E>
    >

function finishDrain(
  primary: Left<unknown> | undefined,
  close: StreamCloseFailure,
) {
  if (!primary || close.error._tag === 'StreamReadError')
    return primary ?? close
  return withSuppressed(
    primary,
    close.error._tag === 'CleanupFailed'
      ? close.error.failures
      : close.error.suppressed,
  )
}

export type StreamError =
  | StreamReadError
  | CleanupFailed<Rejected>
  | Suppressed<StreamReadError, Rejected>
  | StreamExternalError
  | StreamConsumerError
  | StreamTooLarge
  | TextTooLarge
  | LineTooLarge
  | InvalidChunk
  | DecodeError
  | ParseError

export type StreamOptions = {
  readonly signal?: AbortSignal | undefined
  readonly error?: PromiseLike<unknown> | undefined
}

export type ByteOptions = StreamOptions & {
  readonly maxBytes?: number | undefined
}

export type TextOptions = ByteOptions & {
  readonly fatal?: boolean | undefined
}

export type CollectTextOptions = StreamOptions & {
  readonly maxChars?: number | undefined
  /**
   * Observe each string as it is collected. An asynchronous observer finishes
   * before collection continues.
   *
   * @param chunk - String being collected.
   *
   * @example
   * ```ts
   * const parts = async function* () { yield "abc" }
   * await collectText(parts(), { tee: part => console.log(part.length) })
   * ```
   */
  readonly tee?: ((chunk: string) => void | Promise<void>) | undefined
}

type Consumed<E> = void | Either<E, unknown>
export type ConsumeOptions<T, E = never> = StreamOptions & {
  /**
   * Handle one item at a time. Returning or delegating a Left ends consumption.
   *
   * @param chunk - Raw item or successful payload.
   *
   * @example
   * ```ts
   * await consume(lines(new Response("a")), { each: line => console.log(line) })
   * ```
   */
  readonly each: (
    chunk: T,
  ) =>
    | Consumed<E>
    | PromiseLike<Consumed<E>>
    | Generator<Either<E, unknown>, void, unknown>
    | AsyncGenerator<Either<E, unknown>, void, unknown>
}

export type LineOptions = ByteOptions & {
  readonly maxLineBytes?: number | undefined
  readonly fatal?: boolean | undefined
}

/**
 * Transform parsed values from the leaves up, following `JSON.parse`.
 * A primitive token may expose its original spelling through `context.source`.
 *
 * @param key - Property name or the empty string for the root.
 * @param value - Parsed value after nested reviver calls.
 * @param context - Optional source text for primitive tokens.
 *
 * @example
 * ```ts
 * const result = await json(new Response('{"id":"7"}'), {
 *   reviver: (key, value) => key === "id" ? Number(value) : value,
 * })
 * ```
 */
export type JsonReviver = (
  this: unknown,
  key: string,
  value: unknown,
  context: { readonly source?: string },
) => unknown

export type JsonOptions = TextOptions & {
  readonly reviver?: JsonReviver | undefined
}
export type NdjsonOptions = LineOptions & {
  readonly reviver?: JsonReviver | undefined
}

export type SseEvent = {
  readonly event: string
  readonly data: string
  readonly id?: string
  readonly retry?: number
}

type StopResult = { readonly done: true; readonly error: Aborted | StreamError }
type ContinueResult<T> = { readonly done: false; readonly result: T }
type RaceResult<T> = StopResult | ContinueResult<T>
type StopState = {
  readonly promise: Promise<Aborted | StreamError> | undefined
  current: Aborted | StreamError | undefined
  readonly cleanup: () => StreamCloseFailure | undefined
}
type CloseMode = 'cancel' | 'release' | 'misuse'
type ReturnReason = { value: unknown; requested?: boolean }
type MapLinesBehavior = { readonly continueOnMappedLeft?: boolean }
type ReleasableAsyncIterator<T> = AsyncIterator<T> & {
  return(reason?: unknown): Promise<IteratorReturnResult<undefined>>
  release(): void
}

const EMPTY_BYTES = new Uint8Array(0)
const RIGHT_VOID: Right<void> = right(undefined)
const DEFAULT_EVENT = 'message'
const STREAM_DECODE_OPTIONS = { stream: true }
const NOOP = (): undefined => undefined
const NO_STOP: StopState = {
  promise: undefined,
  current: undefined,
  cleanup: NOOP,
}
const STOP_ON_MAPPED_LEFT: MapLinesBehavior = {}
const CONTINUE_ON_MAPPED_LEFT: MapLinesBehavior = {
  continueOnMappedLeft: true,
}

/**
 * Read the entire source into a single byte array. For incremental reads
 * use `chunks` instead.
 *
 * @param source - Response or byte stream to read.
 * @param options - Bound total bytes with `maxBytes` or cancel with `signal`.
 *
 * @example
 * ```ts
 * const payload = await bytes(new Response("abc"), { maxBytes: 512 })
 * ```
 */
function bytes(
  source: ByteSource,
  options?: ByteOptions,
): DelegablePromise<Either<Aborted | StreamError, Uint8Array>> {
  return delegable(readBytes(source, options))
}

async function readBytes(
  source: ByteSource,
  options: ByteOptions = {},
): Promise<Either<Aborted | StreamError, Uint8Array>> {
  const stop = createStopState(options)
  if (stop.current !== undefined) return left(stop.current)

  const immediate = immediateBytes(source, options)
  if (immediate !== undefined) return stop.cleanup() ?? immediate

  const parts: Uint8Array[] = []
  let total = 0
  const iterator = byteIterator(source)
  if (iterator instanceof Left) {
    return stop.cleanup() ?? iterator
  }

  let close: CloseMode = 'release'
  let closeReason: unknown

  try {
    // oxlint-disable-next-line typescript/no-unnecessary-condition
    while (true) {
      let result: IteratorResult<unknown>
      if (stop.promise !== undefined) {
        const next = await nextOrStop(iterator, stop)
        if (next.done) {
          close = 'cancel'
          closeReason = cancelReasonFromError(next.error)
          return left(next.error)
        }
        result = next.result
      } else {
        result = await iterator.next()
      }

      if (result.done === true) return right(concatBytes(parts, total))

      const item = result.value
      const chunk = asBytes(item)
      if (chunk === undefined) {
        Suspension.checkItem(item)
        const error = invalidChunk(item)
        close = 'cancel'
        closeReason = error
        return left(error)
      }

      total += chunk.byteLength
      if (options.maxBytes !== undefined && total > options.maxBytes) {
        const error = streamTooLarge(options.maxBytes, total)
        close = 'cancel'
        closeReason = error
        return left(error)
      }
      parts.push(chunk)
    }
  } catch (cause) {
    closeReason = cause
    close = Suspension.isMisuse(cause) ? 'misuse' : 'cancel'
    if (close === 'misuse') throw cause
    const error = streamReadError(cause)
    return left(error)
  } finally {
    const failure = await closeIterator(iterator, close, closeReason, stop)
    // A close failure is the only result available after a successful drain.
    // oxlint-disable-next-line no-unsafe-finally
    if (failure) return failure
  }
}

/**
 * Decode the complete source as UTF-8, including characters split across chunks.
 *
 * @param source - Response or byte stream to read.
 * @param options - Set `maxBytes` before decoding or `fatal` to reject malformed UTF-8.
 *
 * @example
 * ```ts
 * const page = await text(new Response("café"), { fatal: true })
 * ```
 */
function text(
  source: ByteSource,
  options?: TextOptions,
): DelegablePromise<Either<Aborted | StreamError, string>> {
  return delegable(readText(source, options))
}

async function readText(
  source: ByteSource,
  options: TextOptions = {},
): Promise<Either<Aborted | StreamError, string>> {
  const body = await readBytes(source, options)
  if (body._tag === 'Left') return body
  try {
    return decodeUtf8(body.value, options)
  } catch (cause) {
    return left(streamReadError(cause))
  }
}

/**
 * Decode one JSON document. The success value is unknown until checked.
 * Malformed JSON produces a `ParseError`.
 *
 * @param source - Response or byte stream to read.
 * @param options - Limit input bytes, require strict UTF-8 or supply a JSON `reviver`.
 *
 * @example
 * ```ts
 * const data = await json(new Response("[1,2]"), { maxBytes: 1024 })
 * ```
 */
function json(
  source: ByteSource,
  options?: JsonOptions,
): DelegablePromise<Either<Aborted | StreamError, unknown>> {
  return delegable(readJson(source, options))
}

async function readJson(
  source: ByteSource,
  options: JsonOptions = {},
): Promise<Either<Aborted | StreamError, unknown>> {
  const body = await readText(source, options)
  if (body._tag === 'Left') return body
  try {
    return parseJson(body.value, 'json', options.reviver)
  } catch (cause) {
    return left(streamReadError(cause))
  }
}

/**
 * Read bytes incrementally. Each pull delivers an outcome so the caller
 * can inspect failures or propagate them with `yield*`.
 *
 * @param source - Response or byte stream to read.
 * @param options - Bound total bytes with `maxBytes` or cancel with `signal`.
 *
 * @example
 * ```ts
 * for await (const chunk of chunks(new Response("abc"))) {
 *   if (chunk._tag === "Right") console.log(chunk.value.byteLength)
 * }
 * ```
 */
export function chunks(
  source: ByteSource,
  options: ByteOptions = {},
): AsyncGenerator<
  Either<Aborted | StreamError, Uint8Array>,
  void | StreamCloseFailure,
  unknown
> {
  const returnReason: ReturnReason = { value: undefined }
  return withReturnReason(
    chunksGenerator(source, options, returnReason),
    returnReason,
  )
}

async function* chunksGenerator(
  source: ByteSource,
  options: ByteOptions,
  returnReason: ReturnReason,
): AsyncGenerator<
  Either<Aborted | StreamError, Uint8Array>,
  void | StreamCloseFailure,
  unknown
> {
  const stop = createStopState(options)
  if (stop.current !== undefined) {
    yield left(stop.current)
    return
  }

  const immediate = immediateBytes(source, options)
  if (immediate !== undefined) {
    yield stop.cleanup() ?? immediate
    return
  }

  const iterator = byteIterator(source)
  if (iterator instanceof Left) {
    yield stop.cleanup() ?? iterator
    return
  }

  let bytesRead = 0
  let close: CloseMode = 'release'
  let closeReason: unknown
  let completed = false

  try {
    // oxlint-disable-next-line typescript/no-unnecessary-condition
    while (true) {
      let result: IteratorResult<unknown>
      if (stop.promise !== undefined) {
        const next = await nextOrStop(iterator, stop)
        if (next.done) {
          close = 'cancel'
          closeReason = cancelReasonFromError(next.error)
          yield left(next.error)
          return
        }
        result = next.result
      } else {
        result = await iterator.next()
      }

      if (result.done === true) {
        completed = true
        return
      }

      const item = result.value
      Suspension.checkItem(item)
      const chunk = asByteChunk(item)
      if (chunk._tag === 'Left') {
        close = 'cancel'
        closeReason = chunk.error
        yield chunk
        return
      }

      bytesRead += chunk.value.byteLength
      if (options.maxBytes !== undefined && bytesRead > options.maxBytes) {
        const error = streamTooLarge(options.maxBytes, bytesRead)
        close = 'cancel'
        closeReason = error
        yield left(error)
        return
      }

      yield chunk
    }
  } catch (cause) {
    closeReason = cause
    close = Suspension.isMisuse(cause) ? 'misuse' : 'cancel'
    if (close === 'misuse') throw cause
    const error = streamReadError(cause)
    yield left(error)
  } finally {
    if (close === 'release' && !completed) {
      close = 'cancel'
      closeReason = returnReason.value
    }
    const failure = await closeIterator(iterator, close, closeReason, stop)
    if (failure) {
      // A pending return must finish every enclosing yield* and finally.
      // oxlint-disable-next-line no-unsafe-finally
      if (returnReason.requested) return failure
      yield failure
    }
  }
}

/**
 * Drain an outcome stream, passing successes to `each`. A source or callback
 * Left stops consumption and closes the stream.
 *
 * @param source - Asynchronous sequence of outcomes.
 * @param options - Provide `each` for every item and an optional cancellation `signal`.
 *
 * @example
 * ```ts
 * const source = lines(new Response("a\nb"))
 * const result = await consume(source, { each: line => console.log(line) })
 * ```
 */
function consume<T = never, E = never, E2 = never>(
  source: AsyncSequence<Either<E, T>>,
  options: ConsumeOptions<T, E2>,
): DelegablePromise<Either<DrainError<E | E2>, void>>
/**
 * Process raw items sequentially without buffering the stream. A returned
 * or delegated Left stops consumption. Callback throws and rejections
 * become `StreamConsumerError`.
 *
 * @param source - Readable stream or asynchronous iterable.
 * @param options - Provide `each` for every item and an optional cancellation `signal`.
 *
 * @example
 * ```ts
 * const source = async function* () { yield 1; yield 2 }
 * const result = await consume(source(), { each: n => console.log(n) })
 * ```
 */
function consume<T, E = never>(
  source: StreamSource<T>,
  options: ConsumeOptions<T, E>,
): DelegablePromise<Either<DrainError<E>, void>>
/**
 * Drain a source that can produce raw items or outcomes. Each callback
 * and its generator cleanup finish before the next pull.
 *
 * @param source - Stream to drain.
 * @param options - Provide `each` for every item and an optional cancellation `signal`.
 *
 * @example
 * ```ts
 * const source = lines(new Response("a\nb"))
 * const result = await consume(source, {
 *   *each(line) { yield* ensure(line.length > 0, () => "Empty") },
 * })
 * ```
 */
function consume<T, E, E2 = never>(
  source: StreamSource<T> | AsyncSequence<Either<E, T>>,
  options: ConsumeOptions<T, E2>,
): DelegablePromise<Either<DrainError<E | E2>, void>>
function consume<T, E, E2 = never>(
  source: StreamSource<T> | AsyncSequence<Either<E, T>>,
  options: ConsumeOptions<T, E2>,
): DelegablePromise<Either<DrainError<E | E2>, void>> {
  return delegable(readConsume(source, options))
}

async function readConsume<T, E, E2 = never>(
  source: StreamSource<T> | AsyncSequence<Either<E, T>>,
  options: ConsumeOptions<T, E2>,
): Promise<Either<DrainError<E | E2>, void>> {
  const stop = createStopState(options)
  if (stop.current !== undefined) return left(stop.current)

  const iterator = streamIterator<T | Either<E, T>>(source)
  if (iterator instanceof Left) {
    return stop.cleanup() ?? iterator
  }
  let close: CloseMode = 'release'
  let closeReason: unknown
  let primary: Left<DrainError<E | E2>> | undefined

  try {
    // oxlint-disable-next-line typescript/no-unnecessary-condition
    while (true) {
      let result: IteratorResult<T | Either<E, T>>
      if (stop.promise !== undefined) {
        const next = await nextOrStop(iterator, stop)
        if (next.done) {
          close = 'cancel'
          closeReason = cancelReasonFromError(next.error)
          primary = left(next.error)
          return primary
        }
        result = next.result
      } else {
        result = await iterator.next()
      }

      if (result.done === true) return RIGHT_VOID

      const item = result.value
      Suspension.checkItem(item)
      if (item instanceof Left) {
        close = 'cancel'
        closeReason = item.error
        primary = item
        return item
      }
      const value = item instanceof Right ? item.value : item

      let step: Consumed<E2>
      try {
        const result = options.each(value)
        if (result === undefined) continue
        if (result instanceof Left || result instanceof Right) step = result
        else if (isConsumer(result)) {
          step =
            Symbol.asyncIterator in result
              ? await runAsync(result, consumerCompletion)
              : runSync(result, consumerCompletion)
        } else step = await result
      } catch (cause) {
        close = 'cancel'
        closeReason = cause
        primary = left(streamConsumerError(cause))
        return primary
      }

      if (step instanceof Left) {
        close = 'cancel'
        closeReason = step.error
        primary = step
        return step
      }
    }
  } catch (cause) {
    closeReason = cause
    close = Suspension.isMisuse(cause) ? 'misuse' : 'cancel'
    if (close === 'misuse') throw cause
    primary = left(streamReadError(cause))
    return primary
  } finally {
    const failure = await closeIterator(iterator, close, closeReason, stop)
    // oxlint-disable-next-line no-unsafe-finally
    if (failure) return finishDrain(primary, failure)
  }
}

/**
 * Join string chunks in order. A failed chunk stops collection.
 *
 * @param source - Stream of strings or asynchronous sequence of string outcomes.
 * @param options - Bound total length with `maxChars` or observe chunks with `tee`.
 *
 * @example
 * ```ts
 * const parts = async function* () { yield "ab"; yield "cd" }
 * const result = await collectText(parts(), { maxChars: 4 }) // Right("abcd")
 * ```
 */
function collectText<E = never>(
  source: StreamSource<string> | AsyncSequence<Either<E, string>>,
  options?: CollectTextOptions,
): DelegablePromise<Either<DrainError<E>, string>> {
  return delegable(readCollectText(source, options))
}

async function readCollectText<E = never>(
  source: StreamSource<string> | AsyncSequence<Either<E, string>>,
  options: CollectTextOptions = {},
): Promise<Either<DrainError<E>, string>> {
  const stop = createStopState(options)
  if (stop.current !== undefined) return left(stop.current)

  const iterator = streamIterator<string | Either<E, string>>(source)
  if (iterator instanceof Left) {
    return stop.cleanup() ?? iterator
  }
  const parts: string[] = []
  let chars = 0
  let close: CloseMode = 'release'
  let closeReason: unknown
  let primary: Left<DrainError<E>> | undefined

  try {
    const maxChars = options.maxChars
    const tee = options.tee
    // oxlint-disable-next-line typescript/no-unnecessary-condition
    while (true) {
      let result: IteratorResult<string | Either<E, string>>
      if (stop.promise !== undefined) {
        const next = await nextOrStop(iterator, stop)
        if (next.done) {
          close = 'cancel'
          closeReason = cancelReasonFromError(next.error)
          primary = left(next.error)
          return primary
        }
        result = next.result
      } else {
        result = await iterator.next()
      }

      if (result.done === true) return right(parts.join(''))

      const item = result.value
      Suspension.checkItem(item)
      if (item instanceof Left) {
        close = 'cancel'
        closeReason = item.error
        primary = item
        return item
      }

      const chunk = item instanceof Right ? item.value : item
      chars += chunk.length
      if (maxChars !== undefined && chars > maxChars) {
        const error = textTooLarge(maxChars, chars)
        close = 'cancel'
        closeReason = error
        primary = left(error)
        return primary
      }

      if (tee !== undefined) {
        try {
          const result = tee(chunk)
          if (isPromiseLike(result)) await result
        } catch (cause) {
          close = 'cancel'
          closeReason = cause
          primary = left(streamConsumerError(cause))
          return primary
        }
      }

      parts.push(chunk)
    }
  } catch (cause) {
    closeReason = cause
    close = Suspension.isMisuse(cause) ? 'misuse' : 'cancel'
    if (close === 'misuse') throw cause
    primary = left(streamReadError(cause))
    return primary
  } finally {
    const failure = await closeIterator(iterator, close, closeReason, stop)
    // oxlint-disable-next-line no-unsafe-finally
    if (failure) return finishDrain(primary, failure)
  }
}

/**
 * Decode lines across chunk boundaries, stripping line endings. A final
 * unterminated line is delivered too.
 *
 * @param source - Response or byte stream to read.
 * @param options - Set `maxLineBytes` per line, `maxBytes` overall or `fatal` for strict UTF-8.
 *
 * @example
 * ```ts
 * for await (const row of lines(new Response("a\nb"))) {
 *   if (row._tag === "Right") console.log(row.value)
 * }
 * ```
 */
export function lines(
  source: ByteSource,
  options: LineOptions = {},
): AsyncGenerator<
  Either<Aborted | StreamError, string>,
  void | StreamCloseFailure,
  unknown
> {
  return mapLines(source, options, rightLine)
}

/**
 * Parse newline-delimited JSON one record at a time. A malformed record
 * yields a `ParseError` and the next record can still be read.
 *
 * @param source - Response or byte stream to read.
 * @param options - Set `maxLineBytes` per line, `maxBytes` overall or `fatal` for strict UTF-8. A `reviver` applies per record.
 *
 * @example
 * ```ts
 * for await (const row of ndjson(new Response("1\nbad\n2"))) {
 *   console.log(row._tag) // Right, Left, Right
 * }
 * ```
 */
export function ndjson(
  source: ByteSource,
  options: NdjsonOptions = {},
): AsyncGenerator<
  Either<Aborted | StreamError, unknown>,
  void | StreamCloseFailure,
  unknown
> {
  let reviver: JsonReviver | undefined
  try {
    reviver = options.reviver
  } catch (cause) {
    return singleChunkIterator(left(streamReadError(cause)))
  }
  return mapLines(
    source,
    options,
    reviver === undefined
      ? parseNdjsonLine
      : (line) => parseNdjsonLine(line, reviver),
    undefined,
    CONTINUE_ON_MAPPED_LEFT,
  )
}

/**
 * Read server-sent events. Multiple data lines in one event are joined
 * with a newline. Event data stays a string.
 *
 * @param source - Response or byte stream to read.
 * @param options - Set `maxLineBytes` per line, `maxBytes` overall or `fatal` for strict UTF-8.
 *
 * @example
 * ```ts
 * const response = new Response("data: hello\n\n")
 * for await (const event of sse(response)) {
 *   if (event._tag === "Right") console.log(event.value.data)
 * }
 * ```
 */
export function sse(
  source: ByteSource,
  options: LineOptions = {},
): AsyncGenerator<
  Either<Aborted | StreamError, SseEvent>,
  void | StreamCloseFailure,
  unknown
> {
  let event = DEFAULT_EVENT
  const data: string[] = []
  let id: string | undefined
  let receivedId = false
  let retry: number | undefined

  const flush = function (): Either<never, SseEvent> | undefined {
    if (
      data.length === 0 &&
      event === DEFAULT_EVENT &&
      !receivedId &&
      retry === undefined
    ) {
      return undefined
    }

    const result: { event: string; data: string; id?: string; retry?: number } =
      {
        event,
        data: data.length === 1 ? (data[0] as string) : data.join('\n'),
      }
    if (id !== undefined) result.id = id
    if (retry !== undefined) result.retry = retry

    event = DEFAULT_EVENT
    data.length = 0
    receivedId = false
    retry = undefined
    return right(result)
  }

  return mapLines(
    source,
    options,
    (line) => {
      if (line.length === 0) {
        return flush()
      }

      if (line[0] === ':') return undefined

      const separator = line.indexOf(':')
      const fieldEnd = separator === -1 ? line.length : separator
      const value =
        separator === -1
          ? ''
          : line.slice(
              line.charCodeAt(separator + 1) === 32
                ? separator + 2
                : separator + 1,
            )

      switch (fieldEnd) {
        case 5:
          if (line.startsWith('event')) event = value
          else if (line.startsWith('retry') && /^[0-9]+$/.test(value)) {
            const parsed = Number(value)
            if (Number.isInteger(parsed) && parsed >= 0) retry = parsed
          }
          break
        case 4:
          if (line.startsWith('data')) data.push(value)
          break
        case 2:
          if (!line.startsWith('id') || value.includes('\0')) break
          id = value
          receivedId = true
          break
      }
      return undefined
    },
    flush,
  )
}

function mapLines<A>(
  source: ByteSource,
  options: LineOptions,
  map: (line: string) => Either<StreamError, A> | undefined,
  finish?: () => Either<StreamError, A> | undefined,
  behavior: MapLinesBehavior = STOP_ON_MAPPED_LEFT,
): AsyncGenerator<
  Either<Aborted | StreamError, A>,
  void | StreamCloseFailure,
  unknown
> {
  const returnReason: ReturnReason = { value: undefined }
  return withReturnReason(
    mapLinesGenerator(source, options, map, finish, behavior, returnReason),
    returnReason,
  )
}

async function* mapLinesGenerator<A>(
  source: ByteSource,
  options: LineOptions,
  map: (line: string) => Either<StreamError, A> | undefined,
  finish: (() => Either<StreamError, A> | undefined) | undefined,
  behavior: MapLinesBehavior,
  returnReason: ReturnReason,
): AsyncGenerator<
  Either<Aborted | StreamError, A>,
  void | StreamCloseFailure,
  unknown
> {
  const stop = createStopState(options)
  if (stop.current !== undefined) {
    yield left(stop.current)
    return
  }

  const iterator = byteIterator(source, true)
  if (iterator instanceof Left) {
    yield stop.cleanup() ?? iterator
    return
  }

  let carry = ''
  let bytesRead = 0
  let lineBytes = 0
  let close: CloseMode = 'release'
  let closeReason: unknown
  let completed = false
  let yieldedError: unknown
  try {
    const decoder = createUtf8Decoder(options)
    const maxLineBytes = options.maxLineBytes
    // oxlint-disable-next-line typescript/no-unnecessary-condition
    while (true) {
      let result: IteratorResult<unknown>
      if (stop.promise !== undefined) {
        const next = await nextOrStop(iterator, stop)
        if (next.done) {
          close = 'cancel'
          closeReason = cancelReasonFromError(next.error)
          yield left(next.error)
          return
        }
        result = next.result
      } else {
        result = await iterator.next()
      }

      if (result.done === true) break

      const item = result.value
      const chunk = asBytes(item)
      if (chunk === undefined) {
        Suspension.checkItem(item)
        const error = invalidChunk(item)
        close = 'cancel'
        closeReason = error
        yield left(error)
        return
      }

      bytesRead += chunk.byteLength
      if (options.maxBytes !== undefined && bytesRead > options.maxBytes) {
        const error = streamTooLarge(options.maxBytes, bytesRead)
        close = 'cancel'
        closeReason = error
        yield left(error)
        return
      }

      if (maxLineBytes !== undefined) {
        let lineStart = 0
        for (let index = 0; index < chunk.byteLength; index++) {
          if (chunk[index] !== 10) continue

          lineBytes += index - lineStart
          if (lineBytes > maxLineBytes) {
            const error = lineTooLarge(maxLineBytes, lineBytes)
            close = 'cancel'
            closeReason = error
            yield left(error)
            return
          }

          lineBytes = 0
          lineStart = index + 1
        }

        lineBytes += chunk.byteLength - lineStart
        if (lineBytes > maxLineBytes) {
          const error = lineTooLarge(maxLineBytes, lineBytes)
          close = 'cancel'
          closeReason = error
          yield left(error)
          return
        }
      }

      const decoded = decodeUtf8Chunk(decoder, chunk)
      if (decoded instanceof Left) {
        close = 'cancel'
        closeReason = decoded.error
        yield decoded
        return
      }

      if (decoded.length === 0) continue

      let newline = decoded.indexOf('\n')
      if (newline === -1) {
        carry += decoded
        continue
      }

      let start = 0
      while (newline !== -1) {
        const mapped = map(
          stripTrailingCrString(carry + decoded.slice(start, newline)),
        )
        carry = ''
        if (mapped !== undefined) {
          if (mapped._tag === 'Left') {
            yieldedError = mapped.error
            if (!behavior.continueOnMappedLeft) {
              close = 'cancel'
              closeReason = mapped.error
            }
          }
          yield mapped
          yieldedError = undefined
          if (mapped._tag === 'Left' && !behavior.continueOnMappedLeft) return
        }

        start = newline + 1
        newline = decoded.indexOf('\n', start)
      }

      carry = decoded.slice(start)
    }

    const tail = flushUtf8Decoder(decoder)
    if (tail instanceof Left) {
      close = 'cancel'
      closeReason = tail.error
      yield tail
      return
    }
    if (tail.length > 0) carry += tail

    if (carry.length > 0) {
      const mapped = map(stripTrailingCrString(carry))
      if (mapped !== undefined) {
        if (mapped._tag === 'Left') {
          yieldedError = mapped.error
          if (!behavior.continueOnMappedLeft) {
            close = 'cancel'
            closeReason = mapped.error
          }
        }
        yield mapped
        yieldedError = undefined
        if (mapped._tag === 'Left' && !behavior.continueOnMappedLeft) return
      }
    }

    const final = finish?.()
    if (final !== undefined) {
      if (final._tag === 'Left') {
        yieldedError = final.error
        if (!behavior.continueOnMappedLeft) {
          close = 'cancel'
          closeReason = final.error
        }
      }
      yield final
      yieldedError = undefined
      if (final._tag === 'Left' && !behavior.continueOnMappedLeft) return
    }
    completed = true
  } catch (cause) {
    closeReason = cause
    close = Suspension.isMisuse(cause) ? 'misuse' : 'cancel'
    if (close === 'misuse') throw cause
    const error = streamReadError(cause)
    yield left(error)
  } finally {
    if (close === 'release' && !completed) {
      close = 'cancel'
      closeReason = yieldedError ?? returnReason.value
    }
    const failure = await closeIterator(iterator, close, closeReason, stop)
    if (failure) {
      // A pending return must finish every enclosing yield* and finally.
      // oxlint-disable-next-line no-unsafe-finally
      if (returnReason.requested) return failure
      yield failure
    }
  }
}

function decodeUtf8(
  input: Uint8Array,
  options: { readonly fatal?: boolean | undefined } = {},
): Either<DecodeError, string> {
  return decodeUtf8With(createUtf8Decoder(options), input)
}

function createUtf8Decoder(options: {
  readonly fatal?: boolean | undefined
}): TextDecoder {
  const decoderOptions =
    options.fatal === undefined ? undefined : { fatal: options.fatal }
  return new TextDecoder('utf-8', decoderOptions)
}

function decodeUtf8With(
  decoder: TextDecoder,
  input: Uint8Array,
): Either<DecodeError, string> {
  try {
    return right(decoder.decode(input))
  } catch (cause) {
    return left(decodeError('utf-8', cause))
  }
}

function decodeUtf8Chunk(
  decoder: TextDecoder,
  input: Uint8Array,
): string | Left<DecodeError> {
  try {
    return decoder.decode(input, STREAM_DECODE_OPTIONS)
  } catch (cause) {
    return left(decodeError('utf-8', cause))
  }
}

function flushUtf8Decoder(decoder: TextDecoder): string | Left<DecodeError> {
  try {
    return decoder.decode()
  } catch (cause) {
    return left(decodeError('utf-8', cause))
  }
}

function parseJson(
  input: string,
  format: 'json' | 'ndjson',
  reviver: JsonReviver | undefined,
): Either<ParseError, unknown> {
  try {
    if (reviver === undefined) return right(JSON.parse(input) as unknown)
    return right(JSON.parse(input, reviver) as unknown)
  } catch (cause) {
    return left(parseError(format, cause))
  }
}

function rightLine(line: string): Right<string> {
  return right(line)
}

function parseNdjsonLine(
  line: string,
  reviver?: JsonReviver,
): Either<ParseError, unknown> | undefined {
  return line.length === 0 ? undefined : parseJson(line, 'ndjson', reviver)
}

function concatBytes(
  parts: readonly Uint8Array[],
  totalBytes: number,
): Uint8Array {
  if (parts.length === 0) return EMPTY_BYTES
  if (parts.length === 1) return parts[0] as Uint8Array

  const output = new Uint8Array(totalBytes)
  let offset = 0
  for (const part of parts) {
    output.set(part, offset)
    offset += part.byteLength
  }
  return output
}

function immediateBytes(
  source: ByteSource,
  options: ByteOptions,
): Either<StreamError, Uint8Array> | undefined {
  try {
    const bytes = asBytes(source)
    if (bytes === undefined) return
    const limit = options.maxBytes
    return limit !== undefined && bytes.byteLength > limit
      ? left(streamTooLarge(limit, bytes.byteLength))
      : right(bytes)
  } catch (cause) {
    return left(streamReadError(cause))
  }
}

function asBytes(source: unknown): Uint8Array | undefined {
  if (source instanceof Uint8Array) return source
  if (source instanceof ArrayBuffer) return new Uint8Array(source)
  if (ArrayBuffer.isView(source)) {
    return new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
  }
  return undefined
}

function byteIterator(
  source: ByteSource,
  allowImmediate = false,
): Left<StreamError> | AsyncIterator<unknown> {
  try {
    if (allowImmediate) {
      const bytes = asBytes(source)
      if (bytes !== undefined) return singleChunkIterator(bytes)
    }
    if (isResponse(source) || isRequest(source)) {
      return source.body === null
        ? singleChunkIterator(EMPTY_BYTES)
        : readableIterator(source.body)
    }

    if (isBlob(source)) return readableIterator(source.stream())
    if (isReadableStream(source)) return readableIterator(source)
    if (isAsyncIterable(source)) return source[Symbol.asyncIterator]()

    return left(invalidChunk(source))
  } catch (cause) {
    return left(streamReadError(cause))
  }
}

function streamIterator<T>(
  source: StreamSource<T>,
): AsyncIterator<T> | Left<StreamReadError> {
  try {
    return typeof ReadableStream !== 'undefined' &&
      source instanceof ReadableStream
      ? readableIterator(source)
      : source[Symbol.asyncIterator]()
  } catch (cause) {
    return left(streamReadError(cause))
  }
}

function readableIterator<T>(
  stream: ReadableStream<T>,
): ReleasableAsyncIterator<T> {
  const reader = stream.getReader()

  return {
    next: async () => reader.read(),
    return: async (reason?: unknown) => {
      try {
        await reader.cancel(reason)
      } catch (cause) {
        let streamError: unknown
        try {
          await reader.closed
        } catch (closedCause) {
          streamError = closedCause
        }

        // An errored stream makes cancel() reject with its stored error. That
        // is the original failure reaching teardown, not a second failure.
        if (cause !== streamError) throw cause
      } finally {
        reader.releaseLock()
      }
      return { value: undefined, done: true }
    },
    release: () => reader.releaseLock(),
  }
}

function withReturnReason<Yield, Return, Next>(
  generator: AsyncGenerator<Yield, Return, Next>,
  returnReason: ReturnReason,
): AsyncGenerator<Yield, Return, Next> {
  // oxlint-disable-next-line typescript/unbound-method
  const originalReturn = generator.return

  generator.return = async (value) => {
    returnReason.requested = true
    returnReason.value = value
    return await originalReturn.call(generator, value)
  }

  return generator
}

async function* singleChunkIterator<T>(
  chunk: T,
): AsyncGenerator<T, void, unknown> {
  yield chunk
}

function asByteChunk(chunk: unknown): Either<StreamError, Uint8Array> {
  const bytes = asBytes(chunk)
  return bytes === undefined ? left(invalidChunk(chunk)) : right(bytes)
}

function isConsumer<T>(
  value: T,
): value is Extract<T, Generator | AsyncGenerator> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'next' in value &&
    'return' in value &&
    'throw' in value
  )
}

const consumerCompletion = {
  finish(value: unknown) {
    return value instanceof Left ? value : RIGHT_VOID
  },
  defect(cause: unknown) {
    return left(streamConsumerError(cause))
  },
}

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { readonly then?: unknown }).then === 'function'
  )
}

function stopped(error: Aborted | StreamError): StopState {
  return { promise: undefined, current: error, cleanup: NOOP }
}

function createStopState(options: StreamOptions): StopState {
  try {
    const { signal, error } = options
    if (signal === undefined && error === undefined) return NO_STOP
    if (signal?.aborted) return stopped(aborted(signal.reason))

    const { promise, resolve } = Promise.withResolvers<Aborted | StreamError>()
    function fail(error: Aborted | StreamError) {
      state.current ??= error
      resolve(error)
    }
    const onAbort = () => {
      try {
        fail(aborted(signal?.reason))
      } catch (cause) {
        fail(streamReadError(cause))
      }
    }
    const cleanup = () => {
      try {
        signal?.removeEventListener('abort', onAbort)
      } catch (cause) {
        return closeDefect(cause)
      }
      return undefined
    }
    const state: StopState = { promise, current: undefined, cleanup }
    try {
      signal?.addEventListener('abort', onAbort, { once: true })
      if (error !== undefined) {
        const failed = (cause: unknown) => fail(streamExternalError(cause))
        error.then(failed, failed)
      }
    } catch (cause) {
      cleanup()
      return stopped(streamExternalError(cause))
    }
    // A foreign thenable can settle during registration, before a reader
    // exists to detach the listener in its finally block.
    if (state.current) cleanup()
    return state
  } catch (cause) {
    return stopped(streamReadError(cause))
  }
}

async function nextOrStop<T>(
  iterator: AsyncIterator<T>,
  stop: StopState,
): Promise<RaceResult<IteratorResult<T>>> {
  // A callback or a yielded chunk may have suspended while cancellation
  // won. Starting another pull here could block iterator.return() forever.
  if (stop.current) return { done: true, error: stop.current }
  const result = await Promise.race([iterator.next(), stop.promise!])
  return isStopError(result)
    ? { done: true, error: result }
    : { done: false, result }
}

function isStopError<T>(
  value: IteratorResult<T> | Aborted | StreamError,
): value is Aborted | StreamError {
  return !('done' in value || 'value' in value)
}

async function closeIterator<T>(
  iterator: AsyncIterator<T>,
  mode: CloseMode,
  reason: unknown,
  stop: StopState,
): Promise<StreamCloseFailure | undefined> {
  if (mode === 'misuse') return closeUnowned(iterator, reason, stop)
  const detached = stop.cleanup()
  try {
    if (mode === 'release' && isReadableIterator(iterator)) iterator.release()
    else {
      let end = await iterator.return?.(reason)
      if (end && !end.done) end = await drainSource(iterator, reason)
      // A layered Yeet iterator may report a failed close as its last item.
      if (end?.value instanceof StreamCloseFailure) return end.value
    }
    return detached
  } catch (cause) {
    return closeDefect(
      cause,
      mode === 'cancel' ? reason : undefined,
      stop.current,
    )
  }
}

// A Left returned from a reader's finally would mask the protocol defect.
// Join every suspended finalizer and preserve failures in native disposal
// order. Never pull past an unowned instruction, including during cleanup.
async function closeUnowned<T>(
  iterator: AsyncIterator<T>,
  reason: unknown,
  stop: StopState,
): Promise<never> {
  const detached = stop.cleanup()
  let failure = detached ? Suspension.suppress(reason, detached.cause) : reason
  try {
    let end
    do {
      end = await iterator.return?.(reason)
      const value = end?.value
      if (value instanceof Left)
        failure = Suspension.suppress(
          failure,
          value instanceof StreamCloseFailure ? value.cause : value.error,
        )
    } while (end && !end.done)
  } catch (cause) {
    failure = Suspension.suppress(failure, cause)
  }
  throw failure
}

function closeDefect(
  cause: unknown,
  reason?: unknown,
  stop?: Aborted | StreamError,
): StreamCloseFailure {
  if (stop?._tag === 'Aborted' && isCancellation(cause, stop.reason))
    return new StreamCloseFailure(streamReadError(cause))
  return new StreamCloseFailure(
    reason === undefined
      ? cleanupFailed([rejected(cause)])
      : suppressed(streamReadError(reason), [rejected(cause)]),
  )
}

function isReadableIterator<T>(
  iterator: AsyncIterator<T>,
): iterator is AsyncIterator<T> & { release(): void } {
  return (
    typeof (iterator as { readonly release?: unknown }).release === 'function'
  )
}

function stripTrailingCrString(input: string): string {
  return input.endsWith('\r') ? input.slice(0, -1) : input
}

function isResponse(value: unknown): value is Response {
  return typeof Response !== 'undefined' && value instanceof Response
}

function isRequest(value: unknown): value is Request {
  return typeof Request !== 'undefined' && value instanceof Request
}

function isBlob(value: unknown): value is Blob {
  return typeof Blob !== 'undefined' && value instanceof Blob
}

function isReadableStream(value: unknown): value is ReadableStream<unknown> {
  return (
    typeof ReadableStream !== 'undefined' && value instanceof ReadableStream
  )
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { readonly [Symbol.asyncIterator]?: unknown })[
      Symbol.asyncIterator
    ] === 'function'
  )
}

function streamReadError(cause: unknown): StreamReadError {
  return { _tag: 'StreamReadError', cause }
}

function streamExternalError(cause: unknown): StreamExternalError {
  return { _tag: 'StreamExternalError', cause }
}

function cancelReasonFromError(error: Aborted | StreamError): unknown {
  if (error._tag === 'Aborted') return error.reason
  if (error._tag === 'StreamExternalError') return error.cause
  return error
}

function streamConsumerError(cause: unknown): StreamConsumerError {
  return { _tag: 'StreamConsumerError', cause }
}

function streamTooLarge(maxBytes: number, bytesRead: number): StreamTooLarge {
  return { _tag: 'StreamTooLarge', maxBytes, bytesRead }
}

function textTooLarge(maxChars: number, chars: number): TextTooLarge {
  return { _tag: 'TextTooLarge', maxChars, chars }
}

function lineTooLarge(maxBytes: number, bytesRead: number): LineTooLarge {
  return { _tag: 'LineTooLarge', maxBytes, bytesRead }
}

function invalidChunk(chunk: unknown): InvalidChunk {
  return { _tag: 'InvalidChunk', chunk }
}

function decodeError(encoding: string, cause: unknown): DecodeError {
  return { _tag: 'DecodeError', encoding, cause }
}

function parseError(
  format: 'json' | 'ndjson' | 'sse',
  cause: unknown,
): ParseError {
  return { _tag: 'ParseError', format, cause }
}

// The optimizer uses these only for directly awaited drains.
/**
 * Collect a binary body into one byte array.
 *
 * @param source - Byte buffer, body or stream.
 * @param options - Byte limit, cancellation signal or external error.
 *
 * @example
 * ```ts
 * const result = await bytes(new Blob(["abc"]))
 * ```
 */
const bytesWithObserver: typeof bytes = /* @__PURE__ */ withObserver(
  bytes,
  readBytes,
)
export { bytesWithObserver as bytes }
/**
 * Read a complete UTF-8 body, preserving characters split across chunks.
 *
 * @param source - Byte buffer, body or stream.
 * @param options - Byte limit, strict decoding, signal or external error.
 *
 * @example
 * ```ts
 * const result = await text(new Response("hello"), { maxBytes: 64 })
 * ```
 */
const textWithObserver: typeof text = /* @__PURE__ */ withObserver(
  text,
  readText,
)
export { textWithObserver as text }
/**
 * Decode one UTF-8 JSON document into an unknown value. Check its shape before use.
 *
 * @param source - Byte buffer, body or stream.
 * @param options - Decoding limits, cancellation and optional JSON reviver.
 *
 * @example
 * ```ts
 * const result = await json(new Response("42"))
 * ```
 */
const jsonWithObserver: typeof json = /* @__PURE__ */ withObserver(
  json,
  readJson,
)
export { jsonWithObserver as json }
/**
 * Process a stream one item at a time. Stop on the first failure and wait for cleanup.
 *
 * @param source - Raw stream or asynchronous sequence of outcomes.
 * @param options - Item handler `each` and optional cancellation or external failure.
 *
 * @example
 * ```ts
 * await consume(ndjson(new Response("1\n2")), { each: n => console.log(n) })
 * ```
 */
const consumeWithObserver: typeof consume = /* @__PURE__ */ withObserver(
  consume,
  readConsume,
)
export { consumeWithObserver as consume }
/**
 * Combine strings in order, stopping on failure or a character limit.
 *
 * @param source - String stream or sequence of string outcomes.
 * @param options - Character limit, optional observer and cancellation.
 *
 * @example
 * ```ts
 * const result = await collectText(lines(new Response("a\nb"))) // Right("ab")
 * ```
 */
const collectTextWithObserver: typeof collectText =
  /* @__PURE__ */ withObserver(collectText, readCollectText)
export { collectTextWithObserver as collectText }
