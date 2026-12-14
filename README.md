# yeet

**Typed failures and structured concurrency for TypeScript.** Write a function that can fail at three different steps. Its caller gets a union of the three domain errors and `Rejected` for unexpected failures. Run that function across four workers and yeet also takes care of who cancels the workers, who waits for them, and when it's safe to close their connection.

The example that earned its place in this repo starts with an expense report. Finance sends a malformed row, eight GPUs billed as ergonomic stationery, and a live demo. The demo stops the batch. The GPU transaction throws during rollback. The caller gets the original incident **and** the rollback defect in one serializable result. Forty backlog rows stay unread. [Read the incident report.](docs/nightmare-i.md)

```sh
npm install @big-time/yeet
```

ESM, TypeScript declarations, zero runtime dependencies. Requires Node **26+** or Bun **1.4.5+**.

## Upgrading from 0.9

The examples here target the upcoming [0.10 release](docs/releases/v0.10.0.md). For the published
API, see the [0.9 README](https://github.com/organize/yeet/blob/v0.9.0/README.md).

| 0.9                                                 | 0.10                                     |
| --------------------------------------------------- | ---------------------------------------- |
| `either(function* (raise) { … })`                   | `either(function* () { … })`             |
| `scoped(async function* ({ raise, signal }) { … })` | `scoped(async function* (signal) { … })` |
| `return raise(error)`                               | `return left(error)`                     |
| `raise.capture(work)`                               | `capture(work)`                          |
| `yield* await raise(() => read())`                  | `yield* attempt(() => read())`           |
| `yield* await raise(pending)`                       | `yield* attempt(pending)`                |

The `scoped`, `deadline` and `retry` callbacks now take a `ScopeSignal`
directly. Replace `({ signal })` with `(signal)` and `({ signal: child })`
with `(child)`. Remove `ScopeContext` annotations. Options such as
`deadline({ signal, ms: 500 }, body)` still accept a parent signal.

Import `left`, `capture` and `attempt` from the root or `/flow`. Use
`capture` for local inspection. With `attempt(() => read())`, each delegation
starts a read. With `attempt(pending)`, the promise is already running and
each delegation shares the same outcome.
Passing a function to `left` stores the function as the error.

Returning a live `Left` or `Right` from `either` or a scope preserves that
outcome. Use `return right(outcome)` to keep it as data. A delegated
`attempt` now unwraps one outcome layer too. Remove the second `yield*`
if the operation already returns an `Either`. [Examples](docs/composition.md#map-a-rejection-with-attempt)

An async generator passed to `forkEach` receives the worker's own scope.
Replace `(row, child) => scoped(child, async function* ({ signal }) { … })`
with `async function* (row, signal) { … }` when the entire worker shares
one lifetime. [Task examples](docs/concurrency.md#scoped-forks)

### Imports and type annotations

| 0.9 root export                                                                                 | 0.10 replacement                                                                                        |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `Raise`, `ScopeContext`                                                                         | Remove the injected helper parameter. Annotate a scoped callback's argument as `ScopeSignal` if needed. |
| Schema constructors, option types and schema types                                              | Import the same names from `@big-time/yeet/schema`.                                                     |
| `SerializedEither`, `SerializedLeft`, `SerializedRight`, `SerializedError`, `SerializedPayload` | Import from `@big-time/yeet/result`.                                                                    |
| `ScopeTaskError`, `ScopeTaskErrors`, `ScopeTaskValue`, `ScopeTaskValues`                        | Infer the outcome from the actual fork or group call.                                                   |
| `AllError`, `AllValue`, `AllValues`, `AllResult`, `CollectAllResult`                            | Infer from the call to `all` or `collectAll`. Use `AllInput` to annotate inputs.                        |

For a named operation `load`, use `Awaited<ReturnType<typeof load>>`
for its settled result. For an `Either` or `Exit` result, `InferE<Result>`
includes every observable failure and `InferA<Result>` extracts the success
value. For a fork, the observable failures include scope failures.

`capture(left('Missing'))` now keeps `Left<'Missing'>`. Remove explicit
`capture<E, A>(outcome)` arguments and let the existing outcome supply its
type. A raw stream passed to `consume` with a side-effect-only `each`
callback now infers `Either<Aborted | StreamError, void>`. Returning a
`Left` adds its error to that union.

### Empty searches and defects

- `firstOf` now returns `Left([])` for zero candidates. Replace
  `return fallback` with `yield right(fallback)` if a default should win
  after every earlier attempt failed. Use a bare `return` to stop searching.
- Include `Rejected` when annotating `all`, `collectAll` and `fromJSON`,
  even for immediate inputs. Reading a getter can fail.
- A [stream](docs/streams.md#closing-a-stream) that fails to close can
  report a final `Left<StreamReadError>`. Code that explicitly annotates
  the generator return type should allow `void | Left<StreamReadError>`.

## Upgrading from 0.7

- Keep `either` for sequential generators. For cancellation, resources or
  child work, use `scoped(parent, async function* (signal) { … })`.
  The parent is optional. The result always includes scope failures.
- Use `yield* signal.spawn(task)` for a child whose failure must cancel
  its siblings. A plain `signal.fork(task)` now returns an outcome for the
  caller to inspect. Propagate it with `yield* await`. The same applies
  to fork groups. [Migration examples](docs/concurrency.md#scoped-forks)
- `left` preserves literal tags and infers readonly properties for inline
  object literals. Supply an explicit error type when you need wider types.

## Quick start

First, the expense policy. A claim needs a positive amount in whole cents. A live demo needs someone else's signature.

```ts
import { either as flow, ensure, left } from '@big-time/yeet/flow'

type Claim = { id: string; cents: number; liveDemo: boolean }

function approve(claim: Claim) {
  return flow(function* () {
    yield* ensure(Number.isSafeInteger(claim.cents) && claim.cents > 0, () => ({
      _tag: 'InvalidAmount',
      cents: claim.cents,
    }))
    if (claim.liveDemo) return left({ _tag: 'LiveDemo', id: claim.id })
    return claim.cents
  })
}

// approve(claim) → Either<ClaimError, number>
// ClaimError =
//   | { readonly _tag: 'InvalidAmount'; readonly cents: number }
//   | { readonly _tag: 'LiveDemo'; readonly id: string }
//   | Rejected
```

`Either<E, A>` has two branches. Inside the generator, `yield*` gives you the value of a `Right<A>`. A yielded `Left<E>` ends the flow at that line. The final `return claim.cents` becomes a `Right<number>`.

At the call site, ordinary TypeScript narrowing does the work. Add a policy error and the `satisfies never` check points to the receipt printer that needs a new message.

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

For a log label, `outcomeTag(result)` gives you `'Right'`, `'InvalidAmount'`, `'LiveDemo'`, or `'Rejected'` here. Switching on the original discriminant also gives you the corresponding payload. [Result values and narrowing](docs/reference.md#core)

## Four workers, one ledger

The nightly job uses the same policy. The application supplies a ledger connection and a feed of decoded claims. The scope owns the connection, and each worker passes its child signal to the database write.

```ts
import { attempt, scoped } from '@big-time/yeet'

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

The workers carry the policy errors into the batch. `ClaimError` is shorthand for `InferE<ReturnType<typeof approve>>`. A synchronous throw or rejected write becomes `Rejected`. [Map a rejection to a domain error](docs/composition.md#map-a-rejection-with-attempt) with the second argument to `attempt`. Cancelling the parent produces `Aborted`. If a claim stops the batch and closing the ledger also fails, `Suppressed` carries the claim error and the cleanup rejection. Writes that already completed stay posted.

The placement of `yield* result` is a policy decision. Here it stops the batch on the first failed completion. A reconciliation job that should finish the feed can inspect each `result._tag`, record failed claim IDs, and continue. [Concurrency and resource ownership](docs/concurrency.md) · [Reading NDJSON one record at a time](docs/streams.md)

## What ships

| Import                         | Use it for                                                                                                             |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `@big-time/yeet/result`        | `left`, `right`, narrowing, and JSON envelopes                                                                         |
| `@big-time/yeet/flow`          | Sequential sync or async generators, guards, and rejection capture                                                     |
| `@big-time/yeet`               | Scoped concurrency, cancellation, resources, and composition helpers                                                   |
| `@big-time/yeet/diagnostics`   | [Inspect pending work and trace cancellation](docs/diagnostics.md)                                                     |
| `@big-time/yeet/stream`        | Bounded bodies, NDJSON, SSE, and incremental text                                                                      |
| `@big-time/yeet/schema`        | [Parsing with a Standard Schema](docs/composition.md#parse-with-an-existing-schema) and validating serialized outcomes |
| `@big-time/yeet/unplugin/vite` | Compiling supported generators into ordinary branches. [Other adapters](docs/optimizer.md)                             |

## Benchmarks

The 0.10 performance pass cut V8 allocation for an empty scope by **51%**
and a group of four child tasks by **46%**. The table compares the same
0.10 fixtures before and after the runtime changes. Times are nanoseconds
per operation. Lower is better.

| Operation                      |        V8 bytes |   Node 26.8.1 |     Bun 1.4.5 |
| ------------------------------ | --------------: | ------------: | ------------: |
| Empty scope                    |   4,263 → 2,073 |     850 → 415 |     521 → 311 |
| Three attempts returning Busy  |  13,359 → 6,712 | 2,626 → 1,260 |   1,534 → 921 |
| Four ordinary forkAll children | 25,212 → 13,609 | 4,791 → 2,805 | 5,169 → 2,546 |
| Lazy attempt                   |   2,855 → 2,745 |     534 → 682 |     300 → 271 |
| Parse a successful exit        |       818 → 611 |       94 → 87 |       82 → 56 |
| One bounded worker             |   6,017 → 3,782 |   1,087 → 812 |   1,172 → 712 |

On Node, `attempt` used fewer bytes but ran slower in the full suite.
The timing reversed in isolated runs, so there's no clear speedup.

The optional optimizer [fuses credit recovery](docs/optimizer.md#recovering-a-payment)
in the ferry example. On the separate checkout fixture, generated code delivered
**5.63×** the interpreter's throughput on Node and
**2.30×** on Bun.

A minified browser bundle re-exporting only `either` measured **762 bytes**
gzipped with Bun 1.4.5. For `scoped`, the same test measured **6,119 bytes**.
[Allocation and timing methodology](docs/benchmarks.md#scope-and-schema-allocation-costs)
· [Checkout and stream results](docs/benchmarks.md#throughput)
· [Bundle measurement](docs/reference.md#generator-runners)

## Nightmares

Eight executable incident reports put several features under stress at once. CI replays them on Node and Bun. [What makes a Nightmare](docs/nightmares.md)

- **[Quarterly Synergy Reconciliation](docs/nightmare-i.md)** follows the expense feed through parsing, concurrent policy checks, failed rollback, and a JSON round trip.
- **[The Connection Has Tenure](docs/nightmare-ii.md)** poisons a shared connection on release. Any worker still using it during cleanup identifies itself in the incident memo.
- **[The Backlog That Never Opened](docs/nightmare-iii.md)** stops the baggage belt with four tickets outstanding. Returning one of them jams the machine.
- **[The Reviewer Said Stop](docs/nightmare-iv.md)** gives City Hall one word of a 10,000-token retraction, a stale editorial command and a ticker that breaks during recall.
- **[The Auditor Only Read the Header](docs/nightmare-v.md)** sends 10,000 pages to a museum tape drive. A forged header and a full reel test two ways to lose the archive.
- **[The Printer Lost Its Lease](docs/nightmare-vi.md)** interrupts a government print queue in 36 schedules. Three maintenance tickets must come back in order and 9,997 print orders must stay unread.
- **[The Last Ferry to Yesterday](docs/nightmare-vii.md)** pays two passengers and files one receipt. Restart the refund office after each of 108 shutdowns and prove nobody gets paid twice.
- **[The Office of Premature Congratulations](docs/nightmare-viii.md)** loses a sack of telegrams during a recount. Follow a live trace to the van that still has it.

[Roadmap](docs/roadmap.md) · [Documentation index](docs/README.md) · [API reference](docs/reference.md) · [Property tests and schedule replay](docs/testing.md) · [MIT license](LICENSE)
