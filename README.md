# yeet

Typed failures and structured concurrency for TypeScript.

A payment can be declined. The connection can drop. And, on a particularly
fine Tuesday, both can happen while Finance is closing the ledger.
Yeet gives the caller a typed result and waits for cleanup before handing it over.

[Guide](docs/README.md) · [API reference](docs/reference.md) · [Executable examples](docs/nightmares.md)

```sh
npm install @big-time/yeet
```

ESM with TypeScript declarations and zero runtime dependencies. Use Node **26+**
or Bun **1.4.5+**. These docs follow `main`. For the API in an installed release,
choose its [matching tag](https://github.com/organize/yeet/tags).

## Quick start

An expense claim needs a positive amount in whole cents. A live demo
needs a human signature. Let's write the policy once and let TypeScript
tell us what can go wrong. Save this block as `claim.mts` and run
`node claim.mts` or `bun claim.mts`. The next examples build on this file.

```ts
import { either, ensure, left } from '@big-time/yeet/flow'

type Claim = { id: string; cents: number; liveDemo: boolean }

function approve(claim: Claim) {
  return either(function* () {
    yield* ensure(Number.isSafeInteger(claim.cents) && claim.cents > 0, () => ({
      _tag: 'InvalidAmount',
      cents: claim.cents,
    }))
    if (claim.liveDemo) return left({ _tag: 'LiveDemo', id: claim.id })
    return claim.cents
  })
}

const decision = approve({ id: 'A17', cents: 1200, liveDemo: true })
console.log(JSON.stringify(decision))
// {"_tag":"Left","error":{"_tag":"LiveDemo","id":"A17"}}

// approve(claim) → Either<ClaimError, number>
// ClaimError =
//   | { readonly _tag: 'InvalidAmount'; readonly cents: number }
//   | { readonly _tag: 'LiveDemo'; readonly id: string }
//   | Rejected
```

Read `Either<E, A>` as “a failure of type `E` or a success of type `A`”.
Inside `either(function* () { … })`, three rules explain the whole policy.

- **`yield* step`** unwraps a `Right`. A `Left` stops the flow here. Change
  `cents` to `0` and the live demo never gets a hearing.
- **`return left(error)`** reports a failure directly. Returning an ordinary
  value like `claim.cents` gives the caller a `Right`.
- **`Rejected`** carries an unexpected throw from the generator. The caller
  can tell a broken policy implementation from a perfectly good refusal.

### Handle the result

The receipt printer needs a message for each refusal. Switch on the result
first, then on the error. Add a policy error and TypeScript flags the
`satisfies never` check until you give the printer a new message.

```ts
function receipt(claim: Claim): string {
  const result = approve(claim)
  switch (result._tag) {
    case 'Right':
      // result.value: number
      return `Approved: ${result.value} cents`
    case 'Left': {
      const error = result.error
      switch (error._tag) {
        case 'InvalidAmount':
          return `Check the amount: ${error.cents} cents`
        case 'Rejected':
          return 'Approval failed unexpectedly'
        case 'LiveDemo':
          // error: { readonly _tag: 'LiveDemo'; readonly id: string }
          return `Send claim ${error.id} to a human`
        default:
          return error satisfies never
      }
    }
  }
}
```

For logging, [`outcomeTag(result)`](docs/reference.md#core) from
`@big-time/yeet/result` gives you just the label, such as `'LiveDemo'`.

## Add an async step

The bank accepts approved claims. Its client returns a promise and can
also throw before it starts a request. Pass a function to `attempt` so
Yeet can observe both kinds of failure.

```ts
import { attempt } from '@big-time/yeet/flow'

function reimburse(claim: Claim, pay: (cents: number) => Promise<string>) {
  return either(async function* () {
    const cents = yield* approve(claim)
    return yield* attempt(() => pay(cents))
  })
}
// reimburse(…) → Promise<Either<ClaimError, string>>
```

An invalid claim never reaches `pay`. A successful payment gives you the
receipt ID. A broken connection contributes `Rejected`, which is already
in `ClaimError`. To distinguish an offline bank, [map the rejection](docs/composition.md#map-a-rejection-with-attempt).

## Four workers, one ledger

At night, Finance posts a feed of claims. Open the ledger once, let up to
four workers use it and close it after the last worker finishes. Pass each
worker's own signal to its write so cancellation reaches the database.

```ts
import { scoped } from '@big-time/yeet'

type Ledger = {
  post(id: string, cents: number, signal: AbortSignal): Promise<void>
  close(): Promise<void>
}

function postBatch(
  parent: AbortSignal,
  claims: AsyncIterable<Claim>,
  connect: (signal: AbortSignal) => Promise<Ledger>,
) {
  return scoped(parent, async function* (signal) {
    const ledger = yield* signal.acquire(connect, (db) => db.close())
    let posted = 0

    const workers = signal.forkEach(
      claims,
      { concurrency: 4 },
      async function* (claim, child) {
        const cents = yield* approve(claim) // cents: number
        return yield* attempt(() => ledger.post(claim.id, cents, child))
      },
    )
    for await (const { result } of workers) {
      // result: Exit<ClaimError, void>
      yield* result
      posted++
    }
    return posted
  })
}
// postBatch(…) → Promise<Exit<ClaimError, number>>
```

`Exit<E, A>` is an `Either` that also accounts for cancellation and cleanup.
If the request is cancelled, the caller can see `Aborted`. If a claim fails
and the ledger refuses to close, `Suppressed` carries both failures.

Here `yield* result` stops the batch on the first failed completion. The
scope waits for the workers before closing the ledger. Completed writes
stay posted. To finish the feed instead, inspect each `result._tag`, record
failed claim IDs and keep going.

[Choose a concurrency pattern](docs/concurrency.md) · [Read claims from NDJSON](docs/streams.md#structured-streams) · [Find a stuck release](docs/diagnostics.md)

## Choose an import

| Import                         | Use it for                                                                                                             |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `@big-time/yeet/result`        | `left`, `right`, narrowing, and JSON envelopes                                                                         |
| `@big-time/yeet/flow`          | Sequential sync or async generators, guards, and rejection capture                                                     |
| `@big-time/yeet`               | Scoped concurrency, cancellation, resources, and composition helpers                                                   |
| `@big-time/yeet/diagnostics`   | [Inspect pending work and trace cancellation](docs/diagnostics.md)                                                     |
| `@big-time/yeet/stream`        | Bounded bodies, NDJSON, SSE, and incremental text                                                                      |
| `@big-time/yeet/schema`        | [Parsing with a Standard Schema](docs/composition.md#parse-with-an-existing-schema) and validating serialized outcomes |
| `@big-time/yeet/unplugin/vite` | Compiling supported generators into ordinary branches. [Other adapters](docs/optimizer.md)                             |

If bundle size matters, [measure the imports you use](docs/reference.md#bundle-size).
A minified browser entry exporting only `either` weighs 762 bytes gzipped
in the Bun fixture.

## Where to go next

- [Choose how failures travel](docs/composition.md). Recover a missing receipt, collect every form error or try the next supplier.
- [Send a result over the wire](docs/serialization.md). Tell a valid refusal from a malformed response.
- [Measure the cost](docs/benchmarks.md). Compare tracing on and off, or see what the optional optimizer removes.
- [Read a Nightmare](docs/nightmares.md). Start with [Quarterly Synergy Reconciliation](docs/nightmare-i.md), where eight GPUs arrive under “ergonomic stationery” and rollback has a little incident of its own.

[Documentation](docs/README.md) · [Testing and replay](docs/testing.md) · [MIT license](LICENSE)
