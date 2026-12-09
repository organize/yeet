# yeet

**Typed failures and structured concurrency for TypeScript.** Write the steps of an operation in order. TypeScript infers what can go wrong. When a step fails, yeet stops the flow, cancels its unfinished children, and waits for their cleanup.

Say a payment is declined and rolling back the transaction also fails. The caller needs _both_ facts. In a yeet scope, the decline stays primary and the rollback defect comes back with it. You can inspect that result, serialize it, or hand it to the person whose evening just got interesting. [See the executable incident report.](docs/nightmare-i.md)

[Quick start](#quick-start) · [Concurrency](#the-first-healthy-replica-wins) · [Benchmarks](#benchmarks) · [API reference](docs/reference.md)

## Install

```sh
npm install @big-time/yeet
```

Node **26+** or Bun **1.4.5+**. ESM with TypeScript declarations. The runtime has zero dependencies. For result values alone, import from `@big-time/yeet/result`. Schema adapters, stream helpers, and the build-time optimizer also have separate entry points.

## Quick start

A booking needs a positive seat count and enough seats left. The caller can tell which rule failed straight from the return type.

```ts
import { either, ensure } from '@big-time/yeet/flow'

function reserve(requested: number, available: number) {
  return either(function* (raise) {
    yield* ensure(
      Number.isSafeInteger(requested) && requested > 0,
      () => 'InvalidSeatCount' as const,
    )
    if (requested > available) return raise('SoldOut' as const)
    return { reserved: requested, remaining: available - requested }
  })
}

const result = reserve(3, 2)
// Either<'InvalidSeatCount' | 'SoldOut', { reserved: number; remaining: number }>

if (result._tag === 'Left') console.log(result.error) // SoldOut
```

`Either<E, A>` is a `Left<E>` or a `Right<A>`. Inside `either`, `yield*` unwraps a `Right` and exits on a `Left`. Any function returning an `Either` can be the next step. A plain `return` supplies the success value.

Use `@big-time/yeet/flow` for sequential sync or async generators. Import `either` from the package root when a flow needs a cancellation signal, child tasks, or scoped resources.

## The first healthy replica wins

Two mirrors serve the same manifest. One returns HTTP 503 in 5 ms. The other returns the document in 40 ms. You want the document.

```ts
import { either } from '@big-time/yeet'
import { text } from '@big-time/yeet/stream'

function readManifest(url: URL, signal: AbortSignal) {
  return either(async function* (raise) {
    const response = yield* await raise(() => fetch(url, { signal }))
    if (!response.ok) return raise({ status: response.status, url })
    return yield* await text(response, { signal, maxBytes: 64 * 1024 })
  })
}

function fromMirrors(primary: URL, replica: URL, request: AbortSignal) {
  return either(request, async function* ({ signal }) {
    return yield* await signal.forkFirst([
      (child) => readManifest(primary, child),
      (child) => readManifest(replica, child),
    ])
  })
}
```

The 503 becomes a typed failure for that mirror. A successful read wins, and yeet aborts and awaits any unfinished sibling. If both mirrors fail, the errors come back in **input order**, so you know which endpoint produced each one. Passing the child signal through to `fetch` and the body reader lets cancellation reach the actual I/O. [Concurrency and resource ownership](docs/concurrency.md)

## Nightmares

These are executable examples. CI runs all three on Node and Bun.

| Incident                                                    | What the program checks                                                                                                                     |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| [Quarterly Synergy Reconciliation](docs/nightmare-i.md)     | A bad expense stops the batch. A sibling's rollback throws. Both failures survive a JSON round trip, and the rest of the feed stays unread. |
| [The Connection Has Tenure](docs/nightmare-ii.md)           | Four workers borrow one connection. Poison it on release and the test tells you exactly who touched it too late.                            |
| [The Backlog That Never Opened](examples/nightmare-iii.mts) | Stop a dispatcher after one retry. The retry cursor closes and the fresh-job cursor never opens.                                            |

The test suite also explores races directly. It enumerates all 40 event orders in a one-worker teardown model, samples larger schedules, and replays the minimized case that once closed an iterator twice. [Testing and replay](docs/testing.md)

## Benchmarks

The optional unplugin turns supported `either` generators into ordinary branches at build time. On the checkout fixture, the generated code handled **6.30×** the throughput of the generator runtime on Node 26.14.0 and **2.32×** on Bun 1.4.5. Both variants run the same source, and the benchmark checks their outputs before timing. [Measurements and reproduction commands](docs/benchmarks.md) · [Optimizer setup and supported syntax](docs/optimizer.md)

## Guides

| What you're building                                                          | Where to start                                                 |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------- |
| A worker pool with bounded concurrency, cancellation, and shared resources    | [Scopes, forks, and resource acquisition](docs/concurrency.md) |
| An NDJSON feed, an SSE consumer, or a size-limited request body               | [Streams and bytes](docs/streams.md)                           |
| Validation that reports every error, or a fallback that tries several sources | [Composition helpers](docs/composition.md)                     |
| A result that crosses a process boundary and needs validation on arrival      | [Serialization and schemas](docs/serialization.md)             |

[Documentation index](docs/README.md) · [API reference](docs/reference.md) · [MIT license](LICENSE)
