[← README](../README.md) · [Documentation](./README.md)

# Streams And Bytes

Stream helpers live on a separate subpath so the core stays tiny:

```ts
import { bytes, collectText, consume, ndjson, sse } from '@big-time/yeet/stream'
```

They are dependency-free and built for the sort of code that reads request
bodies, AI SDK deltas, NDJSON tool streams, and server-sent events. The rule is
simple: helpers that return one final value return `Promise<Either<...>>`;
helpers that produce many values are async iterables of `Either`, so each item
can be handled with the same old `yield*`.

Stream helpers also compose with the build-time optimizer in non-abortable
flows. Bounded steps like `yield* await json(body)` and structured item steps
like `for await (const next of ndjson(body)) { const item = yield* next }`
lower to plain `await`s, loops, and `Left` checks. The parser still decodes bytes and enforces the configured limits.

## Bounded Bodies

Use `bytes`, `text`, and `json` when you want one bounded result:

```ts
import { scoped } from '@big-time/yeet'
import { bytes } from '@big-time/yeet/stream'

const result = await scoped(signal, async function* (signal) {
  const file = yield* await bytes(request, {
    maxBytes: 25_000_000,
    signal,
  })

  const doc = yield* await extractText(file)
  return yield* await indexDocument(doc)
})

// inferred:
// Exit<
//   StreamError | ExtractTextError | IndexDocumentError,
//   IndexedDocument
// >
```

`bytes` accepts `Request` / `Response` bodies, `Blob`, `ReadableStream`,
`AsyncIterable`, `ArrayBuffer`, and `Uint8Array`-ish views. Direct byte inputs
are returned without copying; multiple chunks are copied once at the end.

## Reading exact JSON integers

`json` and `ndjson` accept a native JSON reviver. For a numeric token,
`context.source` preserves the digits the producer sent, even when its value
exceeds the safe integer range.

```ts
const payments = ndjson(body, {
  reviver(key, value, context) {
    if (
      key === 'paymentId' &&
      typeof value === 'number' &&
      context.source !== undefined
    ) {
      return BigInt(context.source)
    }
    return value
  },
})
// payments: AsyncGenerator<Either<Aborted | StreamError, unknown>, void | Left<StreamReadError>, unknown>
```

A token of `9007199254740993` becomes `9007199254740993n`. A token of
`12.5` makes `BigInt` throw. Both helpers preserve the thrown cause in a
`ParseError`, and an NDJSON consumer can continue with the next record.
Parsed output has type `unknown` until the caller validates it.

## AI Text Deltas

For token or text streams, `collectText` avoids allocating a `Right` for every
successful chunk. It drains the stream, optionally tees each delta, and joins
once:

```ts
import { scoped } from '@big-time/yeet'
import { collectText } from '@big-time/yeet/stream'

const result = await scoped(signal, async function* (signal) {
  const text = yield* await collectText(generation.textStream, {
    tee: (delta) => writer.write(delta),
    maxChars: 200_000,
    signal,
    error: providerError.promise,
  })

  return text
})

// result: Exit<StreamError, string>
```

If you do not want a final string, use `consume(source, { each, signal })`.
`each` may return a `Left` to stop early, and throws/rejections become
`Left<StreamConsumerError>`.

```ts
import { left } from '@big-time/yeet'

const result = await consume(generation.textStream, {
  signal,
  each(delta) {
    if (meter.full()) return left('QuotaReached')
    writer.write(delta)
    meter.add(delta.length)
  },
})

// result: Either<Aborted | StreamError | 'QuotaReached', void>
```

## Structured Streams

For protocols where each item can fail independently, use the async iterable
helpers. They allocate an `Either` per parsed item because that is what makes
`yield* next` work. In exchange, the loop stays ordinary JavaScript:

```ts
import { attempt, left, scoped } from '@big-time/yeet'
import { sse } from '@big-time/yeet/stream'

const result = await scoped(signal, async function* (signal) {
  const res = yield* attempt(() => fetch(url, { signal }))

  for await (const next of sse(res, { signal })) {
    const event = yield* next

    if (event.event === 'error') {
      return left({ _tag: 'ProviderError' as const, data: event.data })
    }

    yield* await handleProviderEvent(event)
  }

  return 'done' as const
})

// inferred:
// Exit<
//   StreamError | ProviderError | HandleProviderEventError,
//   "done"
// >
```

An expense feed can recover from a malformed record and still stop on a broken
connection. Check the error before yielding the row:

```ts
import { scoped } from '@big-time/yeet'
import { ndjson } from '@big-time/yeet/stream'

function readClaims(response: Response, parent: AbortSignal) {
  return scoped(parent, async function* (signal) {
    const records: unknown[] = []
    let malformed = 0
    for await (const row of ndjson(response, { signal, maxBytes: 1_000_000 })) {
      if (row._tag === 'Left') {
        if (row.error._tag !== 'ParseError') return row
        malformed++
        continue
      }
      records.push(row.value)
    }
    return { records, malformed }
  })
}
// readClaims(…) → Promise<Exit<StreamError, { records: unknown[]; malformed: number }>>
```

A successful row has type `unknown`: valid JSON could just as easily be
`42` as an expense. Validate its fields before passing it to the posting job.
A byte limit, decoder failure, or source read error ends the stream.

Cancellation follows the same cooperative rule as `scoped(signal, ...)`: pass
the signal to the driver and to the stream helper. If the source ignores the
signal and leaves a pull pending, joining that source during cleanup can still take time.

## Closing a stream

A failed close at exhaustion produces a final `Left<StreamReadError>`.
When pulling manually, check the value returned by `await iterator.return()`
too. A bare `break` waits for cleanup but JavaScript discards that return
value. Use `consume` if you need to observe a failure while stopping early.
If cancellation has a reason and closing fails, the read error’s `cause`
is a native `SuppressedError` with the close defect in `error` and the
cancellation reason in `suppressed`.

Consumer-driven exits tear down the source too. If you `break` a
`for await (const next of ndjson(...) | sse(...) | lines(...) | chunks(...))`
loop, or `consume()` stops because `each` returns a `Left`, yeet cancels the
underlying `ReadableStream` instead of merely releasing the reader lock. When
there is a concrete reason, yeet passes it through to `cancel(reason)`:
`signal.reason` for aborts, the external error cause for `options.error`, and
the typed stream error for fatal stream failures. A plain consumer `break` has
no deeper reason to hand down; sometimes the answer is simply "we are done
here."

---

[← Documentation](./README.md)
