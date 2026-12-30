[Guide](README.md) · [Recipes](recipes.md) · [API reference](reference.md)

# Streams and bytes

A single receipt fits in memory. A year of receipts may deserve a different
plan. Import the helpers you need from `@big-time/yeet/stream`.

| Input                           | Helper                                                    | What you receive                                      |
| ------------------------------- | --------------------------------------------------------- | ----------------------------------------------------- |
| One body                        | [`bytes`, `text`, `json`](#bounded-bodies)                | A promise of one result                               |
| A feed                          | [`chunks`, `lines`, `ndjson`, `sse`](#structured-streams) | An async iterable of results                          |
| Text deltas                     | [`collectText`](#text-deltas)                             | A promise of the joined string as a result            |
| A stream you only need to drain | [`consume`](#delegate-work-for-each-row)                  | A final result after the callback processes each item |

**Set limits explicitly.** Use `maxBytes` for the whole byte source,
`maxLineBytes` for individual lines and `maxChars` for accumulated text.
Use `fatal: true` to report malformed UTF-8 as a decode failure. Pass the
scope signal to both the source and the reader.

In the examples, `ReadFailure` abbreviates
`Exclude<StreamError, CleanupFailed | Suppressed>`. A scope already
accounts for failures while closing the stream in its `Exit` type.

## Bounded bodies

Use `bytes`, `text`, and `json` when you want one bounded result:

```ts
import { scoped } from '@big-time/yeet'
import { bytes } from '@big-time/yeet/stream'

const result = await scoped(parent, async function* (signal) {
  const file = yield* bytes(request, {
    maxBytes: 25_000_000,
    signal,
  })

  const doc = yield* await extractText(file)
  return yield* await indexDocument(doc)
})

// inferred:
// Exit<
//   ReadFailure | ExtractTextError | IndexDocumentError,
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

## Text deltas

A chat client may need to display each delta and save the complete answer.
`collectText` passes each delta to `tee` and joins the text once at the end.

```ts
import { scoped } from '@big-time/yeet'
import { collectText } from '@big-time/yeet/stream'

const result = await scoped(parent, async function* (signal) {
  const text = yield* collectText(generation.textStream, {
    tee: (delta) => writer.write(delta),
    maxChars: 200_000,
    signal,
    error: providerError.promise,
  })

  return text
})

// result: Exit<ReadFailure, string>
```

If you do not want a final string, use `consume(source, { each, signal })`.
`each` may return a `Left` to stop early, and throws/rejections become
`Left<StreamConsumerError>`.

```ts
import { left } from '@big-time/yeet'
import { consume } from '@big-time/yeet/stream'

const result = await consume(generation.textStream, {
  signal,
  each(delta) {
    if (meter.full()) return left('QuotaReached')
    writer.write(delta)
    meter.add(delta.length)
  },
})

// result: Either<DrainError<'QuotaReached'>, void>
```

## Delegate work for each row

[Follow a rejected row through disposal](recipes.md#follow-one-failure-through-an-import)
to see the order in which the source and its ledger close.

When a bad row should stop the import, delegate directly inside `each`.
The source supplies the unwrapped success value. The schema supplies the
type of `claim`.

```ts
import { parse } from '@big-time/yeet/schema'
import { consume, ndjson } from '@big-time/yeet/stream'
import { z } from 'zod'

const claimSchema = z.object({ id: z.string(), cents: z.number().int() })
const ledger = new Map<string, number>()

function importClaims(response: Response, signal: AbortSignal) {
  return consume(ndjson(response, { signal }), {
    signal,
    async *each(row) {
      const claim = yield* parse(claimSchema, row)
      ledger.set(claim.id, claim.cents)
    },
  })
}
// importClaims(…) → DelegablePromise<Either<DrainError<Aborted | StreamError | InvalidInput | Rejected>, void>>
```

A synchronous `*each` works too. Ordinary callbacks can return a `Left`.
Generator callbacks delegate failures with `yield*` and return void.
Either form stops the drain on failure. Yeet waits for the callback
and its `finally` blocks before pulling again. Forward the signal to pending
I/O inside the callback so cancellation can interrupt it. Earlier writes
remain visible if a later record fails.

## Structured streams

To skip both malformed JSON and invalid claims, give each row a worker.
The inner `yield* row` propagates a syntax error before the schema runs.
The outer `yield*` delivers the validated claim. The desk decides which
failures to forgive after the worker closes.

```ts
import { recover, right, scoped, type Either } from '@big-time/yeet'
import { parse } from '@big-time/yeet/schema'
import { ndjson } from '@big-time/yeet/stream'
import { z } from 'zod'

const claim = z.object({ cents: z.number().int().positive() })

async function* readClaim<E = never>(row: Either<E, unknown>) {
  return yield* parse(claim, yield* row)
}

function readClaims(response: Response, parent: AbortSignal) {
  return scoped(parent, async function* (s) {
    const rows = ndjson(response, { signal: s, maxBytes: 1_000_000 })
    const jobs = s.forkEach(rows, { concurrency: 3 }, readClaim)

    let cents = 0
    let skipped = 0
    for await (const { result } of jobs) {
      const payment = yield* recover(result, {
        ParseError: () => right(null),
        InvalidInput: () => right(null),
      })
      if (payment === null) skipped++
      else cents += payment.cents
    }
    return { cents, skipped }
    // Inferred success: { readonly cents: number; readonly skipped: number }
  })
}
```

`readClaim` only needs to know that a row can fail. TypeScript infers
`E` from the source passed to `forkEach`. The default `never` covers an
input of only `Right` values. Keep the payload `unknown` until the schema
checks it. Writing `Either<unknown, unknown>` instead would absorb every
worker failure into `unknown`, including `InvalidInput`.

Workers finish in completion order. Use the completion's `index` if you
need to restore input order. A byte limit, decoder failure or source read
error still stops the import. If cleanup also fails, `Suppressed` retains
the original refusal and the cleanup error together. Neither handler
silently discards a failed release.

For server-sent events, the provider can report an error inside a perfectly
valid event. Here a broken stream and a provider refusal both stop the job,
with distinct tags for the caller.

```ts
import { attempt, left, scoped } from '@big-time/yeet'
import { sse } from '@big-time/yeet/stream'

const result = await scoped(parent, async function* (signal) {
  const res = yield* attempt(() => fetch(url, { signal }))

  for await (const next of sse(res, { signal })) {
    const event = yield* next

    if (event.event === 'error') {
      return yield* left({ _tag: 'ProviderError', data: event.data })
    }

    yield* await handleProviderEvent(event)
  }

  return 'done' as const
})

// inferred:
// Exit<
//   ReadFailure | ProviderError | HandleProviderEventError,
//   "done"
// >
```

Cancellation follows the same cooperative rule as `scoped(signal, ...)`: pass
the signal to the driver and to the stream helper. If the source ignores the
signal and leaves a pull pending, joining that source during cleanup can still take time.

## When the producer expects a reply

A sequence reader calls `next()`. Returning `right(stamp)` from `each`
lets `consume` continue. The producer receives `undefined`. Likewise,
`forkEach` delivers each worker result to the loop.

If the generator requires a stamp, drive it explicitly.

```ts
async function* desk() {
  const stamp: { serial: number } = yield 'passport'
  return stamp.serial
}

const source = desk()
const question = await source.next()
if (question.done) throw new Error('Desk closed')
const end = await source.next({ serial: 7 })
if (end.done) console.log(end.value) // end.value: number
```

TypeScript now rejects `consume(desk(), …)` and other sequence reads that
would skip a required answer. Optional answers still work. Keep the
generator's inferred type visible. Widening it to `AsyncIterable<string>`
can erase the reply requirement. [The passport office](nightmare-passport.md)
handles two different answers, early shutdown and a failed printer flush.

## Closing a stream

A failed close after a successful drain returns `CleanupFailed`. A failed
pull, including a generator that throws during its last `.next()`, returns
`StreamReadError`. When pulling manually, check the value returned by
`await iterator.return()` too. A bare `break` waits for cleanup but JavaScript
discards that return value. Use `consume` to keep both failures. If your
callback returns `left(busy)` and closing rejects, `Suppressed.error` is
`busy` and the rejection is in `suppressed[0].cause`.

If a scope is interrupted while delegating `consume`, cancellation can
win before the stream finishes closing. A distinct close defect then
appears in the scope's `suppressed` list as `Rejected(cause)`. The original
abort reason stays primary. A late ordinary row refusal adds no defect.

A generator can yield again inside `finally`. When a source suspends
during close, Yeet calls `return()` again until it finishes or throws.
This runs enclosing finalizers and skips code after a cleanup yield.
Use `await` for asynchronous cleanup. A source that never finishes
returning can keep its owner open. The same [shutdown tests](../src/ownership-laws.test.ts)
cover `consume`, layered streams, `forkEach`, `select` and `broadcast`.

Consumer-driven exits tear down the source too. If you `break` a
`for await (const next of ndjson(...) | sse(...) | lines(...) | chunks(...))`
loop, or `consume()` stops because `each` returns a `Left`, yeet cancels the
underlying `ReadableStream` instead of merely releasing the reader lock. When
there is a concrete reason, yeet passes it through to `cancel(reason)`:
`signal.reason` for aborts, the external error cause for `options.error`, and
the typed stream error for fatal stream failures. A plain `break` passes no reason.

---

[Guide](README.md) · [Share one source across consumers](concurrency.md#broadcast-one-source-to-named-consumers)
