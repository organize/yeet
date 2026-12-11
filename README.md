# yeet

**Typed failures and structured concurrency for TypeScript.** Write a function that can fail at three different steps. Its caller gets a union of the three errors. Run that function across four workers and yeet also takes care of who cancels the workers, who waits for them, and when it's safe to close their connection.

The example that earned its place in this repo starts with an expense report. Finance sends a malformed row, eight GPUs billed as ergonomic stationery, and a live demo. The demo stops the batch. The GPU transaction throws during rollback. The caller gets the original incident **and** the rollback defect in one serializable result. Forty backlog rows stay unread. [Read the incident report.](docs/nightmare-i.md)

```sh
npm install @big-time/yeet
```

ESM, TypeScript declarations, zero runtime dependencies. Requires Node **26+** or Bun **1.4.5+**.

## Quick start

First, the expense policy. A claim needs a positive amount in whole cents. A live demo needs someone else's signature.

```ts
import { either as flow, ensure } from '@big-time/yeet/flow'

type Claim = { id: string; cents: number; liveDemo: boolean }

function approve(claim: Claim) {
  return flow(function* (raise) {
    yield* ensure(Number.isSafeInteger(claim.cents) && claim.cents > 0, () => ({
      _tag: 'InvalidAmount' as const,
      cents: claim.cents,
    }))
    if (claim.liveDemo) return raise({ _tag: 'LiveDemo', id: claim.id })
    return claim.cents
  })
}

// Inferred error: { _tag: 'InvalidAmount'; cents: number }
//               | { readonly _tag: 'LiveDemo'; readonly id: string }
// Inferred success: number
```

`Either<E, A>` has two branches. Inside the generator, `yield*` gives you the value of a `Right<A>`. A yielded `Left<E>` ends the flow at that line. The final `return claim.cents` becomes a `Right<number>`.

At the call site, ordinary TypeScript narrowing does the work. Add a policy error and the `satisfies never` check points to the receipt printer that needs a new message.

```ts
function receipt(claim: Claim): string {
  const result = approve(claim)
  switch (result._tag) {
    case 'Right':
      return `Approved: ${result.value} cents`
    case 'Left': {
      const error = result.error
      switch (error._tag) {
        case 'InvalidAmount':
          return `Check the amount: ${error.cents} cents`
        case 'LiveDemo':
          return `Send claim ${error.id} to a human`
        default:
          return error satisfies never
      }
    }
  }
}
```

For a log label, `outcomeTag(result)` gives you `'Right'`, `'InvalidAmount'`, or `'LiveDemo'` here. Switching on the original discriminant also gives you the corresponding payload. [Result values and narrowing](docs/reference.md#core)

## Four workers, one ledger

The nightly job uses the same policy. The application supplies a ledger connection and a feed of decoded claims. The scope owns the connection, and each worker passes its child signal to the database write.

```ts
import { either } from '@big-time/yeet'

type Ledger = {
  post(id: string, cents: number, signal: AbortSignal): Promise<void>
  close(): Promise<void>
}

function postBatch(
  parent: AbortSignal,
  claims: AsyncIterable<Claim>,
  connect: (signal: AbortSignal) => Promise<Ledger>,
) {
  return either(parent, async function* ({ signal }) {
    const ledger = yield* signal.acquire(connect, (db) => db.close())
    let posted = 0

    const workers = signal.forkEach(
      claims,
      { concurrency: 4 },
      (claim, child) =>
        flow(async function* (raise) {
          const cents = yield* approve(claim)
          return yield* await raise(() => ledger.post(claim.id, cents, child))
        }),
    )
    for await (const { result } of workers) {
      yield* result
      posted++
    }
    return posted
  })
}
```

The inferred return type can be written as `Promise<Exit<ClaimError, number>>`, where `ClaimError = InferE<ReturnType<typeof approve>>`. A rejected write becomes `Rejected`. Cancelling the parent produces `Aborted`. If a claim stops the batch and closing the ledger also fails, `Suppressed` carries the claim error and the cleanup rejection. Writes that already completed stay posted.

The placement of `yield* result` is a policy decision. Here it stops the batch on the first failed completion. A reconciliation job that should finish the feed can inspect each `result._tag`, record failed claim IDs, and continue. [Concurrency and resource ownership](docs/concurrency.md) · [Reading NDJSON one record at a time](docs/streams.md)

## What ships

| Import                         | Use it for                                                                                 |
| ------------------------------ | ------------------------------------------------------------------------------------------ |
| `@big-time/yeet/result`        | `left`, `right`, narrowing, and JSON envelopes                                             |
| `@big-time/yeet/flow`          | Sequential sync or async generators, guards, and rejection capture                         |
| `@big-time/yeet`               | Scoped concurrency, cancellation, resources, and composition helpers                       |
| `@big-time/yeet/stream`        | Bounded bodies, NDJSON, SSE, and incremental text                                          |
| `@big-time/yeet/schema`        | Validating outcomes received over the wire                                                 |
| `@big-time/yeet/unplugin/vite` | Compiling supported generators into ordinary branches. [Other adapters](docs/optimizer.md) |

## Benchmarks

A minified browser bundle importing just `either` measured **910 bytes gzipped** from `/flow` and **5,495 bytes** from the scoped root with Bun 1.4.5. The optional optimizer tackles a different cost. On the checkout fixture, its generated code ran at **6.30×** the generator runtime's throughput on Node 26.14.0 and **2.32×** on Bun 1.4.5. [Bundle measurement](docs/reference.md#generator-runners) · [Throughput and methodology](docs/benchmarks.md)

## Nightmares

Five incident reports double as executable tests. CI runs them on Node and Bun.

- **[Quarterly Synergy Reconciliation](docs/nightmare-i.md)** follows the expense feed through parsing, concurrent policy checks, failed rollback, and a JSON round trip.
- **[The Connection Has Tenure](docs/nightmare-ii.md)** poisons a shared connection on release. Any worker still using it during cleanup identifies itself in the incident memo.
- **[The Backlog That Never Opened](examples/nightmare-iii.mts)** ends a dispatch shift after one retry and checks whether the fresh-job cursor ever opened.
- **[The Reviewer Said Stop](examples/nightmare-iv.mts)** gives a reviewer one word against a ten-thousand-token draft. A switch on the source decides when to put the pen down.

- **[The Auditor Only Read the Header](examples/nightmare-v.mts)** sends one upload to three consumers. A slow staging client sets the pace, and a failed rollback travels with the header rejection.

[Documentation index](docs/README.md) · [API reference](docs/reference.md) · [Property tests and schedule replay](docs/testing.md) · [MIT license](LICENSE)
