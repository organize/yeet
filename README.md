# yeet

Structured control flow for TypeScript. Delegate fallible steps with
`yield*`, return failures as values and keep resources alive until the
last child finishes.

A claim can need human review. A ledger can fail to close. On a particularly
fine Tuesday, Finance gets both failures in the same batch.
Yeet gives the caller a typed result and waits for cleanup before handing it over.

[Guide](docs/README.md) · [API reference](docs/reference.md) · [Executable examples](docs/nightmares.md) · [Design](docs/architecture.md)

```sh
npm install @big-time/yeet
```

ESM with TypeScript declarations and zero runtime dependencies. Use Node **26+**
or Bun **1.4.5+**. These docs follow `main`. For the API in an installed release,
choose its [matching tag](https://github.com/organize/yeet/tags).

## Quick start

A reimbursement starts with an unknown payload. Check the claim, find the
account on file for it, then ask the bank to pay. If any step fails, the
remaining steps never run.

```ts
import { attempt, either } from '@big-time/yeet'
import { parse } from '@big-time/yeet/schema'
import { z } from 'zod'

const claimSchema = z.object({
  id: z.string(),
  cents: z.int().positive(),
})

function reimburse(input: unknown) {
  return either(async function* () {
    const claim = yield* parse(claimSchema, input)
    const account = yield* findAccount(claim.id)
    const receipt = yield* attempt(() => bank.pay(account, claim.cents))
    return receipt
  })
}
// reimburse(input) → OutcomePromise<Either<InvalidInput | AccountNotFound | Rejected, string>>
```

**Delegate each fallible step with `yield*`. Return the successful value
normally.** A `Right` gives you its value. A `Left` ends the flow and carries
its error to the caller. TypeScript infers the full error union.

`reimburse` returns an [outcome promise](docs/composition.md#delegate-or-inspect).
Use `yield* reimburse(input)` inside another async flow or `await reimburse(input)`
to inspect the result.

- `yield* parse(...)` checks the input and gives you the transformed claim.
  Bad input gives you `InvalidInput` with the schema's issues and field paths.
  Use `await parse(...)` to inspect the outcome yourself.
- `findAccount` returns an `Either` immediately. A missing account gives
  you `AccountNotFound` with the claim ID.
- `attempt` calls the bank and awaits its promise. A throw or a rejected
  promise becomes `Rejected` with the original cause. Unexpected throws
  in the generator also become `Rejected`.

### Run it

The example uses Zod 4. Yeet accepts [any Standard Schema v1 validator](docs/composition.md#parse-with-an-existing-schema).
Install Zod with `npm install zod@4`. Save the block above and this one
together as `claim.mts`, then run `node claim.mts` or `bun claim.mts`.

```ts
import { ensure } from '@big-time/yeet'

const accounts = new Map([['A17', 'Finance']])

function findAccount(id: string) {
  return ensure(
    accounts.get(id),
    (account) => account !== undefined,
    () => ({ _tag: 'AccountNotFound', id }),
  )
}

const bank = {
  async pay(account: string, cents: number) {
    return `Paid ${cents} cents to ${account}`
  },
}

const decision = await reimburse({ id: 'A17', cents: 1200 })
console.log(JSON.stringify(decision))
// {"_tag":"Right","value":"Paid 1200 cents to Finance"}
```

Change `id` to `'B'` to see the lookup fail. Now set `cents` to `0` too.
You'll get `InvalidInput` because the flow stops before the lookup.

### Handle the result

Read `Either<E, A>` as “a failure of type `E` or a success of type `A`”.
Use `match` to turn the result into a message. TypeScript infers each
handler's argument. Add a new failure to the flow and TypeScript asks
for its handler here.

```ts
import { match } from '@big-time/yeet'

async function receipt(input: unknown) {
  return match(await reimburse(input), {
    Right: (payment) => payment,
    InvalidInput: ({ issues }) =>
      issues.map((issue) => issue.message).join(', '),
    AccountNotFound: ({ id }) => `Add an account for claim ${id}`,
    Rejected: () => 'Payment failed unexpectedly',
  })
}
```

## Add a business rule

Finance reviews claims above 50,000 cents before posting them to the
ledger. The schema already checked the amount. Use `ensure` to apply
the posting policy to a parsed claim.

```ts
type Claim = z.output<typeof claimSchema>

function approve(claim: Claim) {
  return ensure(
    claim.cents,
    (cents) => cents <= 50_000,
    () => ({ _tag: 'ReviewRequired', id: claim.id }),
  )
}
// approve(claim) → Either<ReviewRequired | Rejected, number>
```

On success, `ensure` returns the amount in a `Right`. Only a failed check
builds the `ReviewRequired` error. To apply the same policy before payment,
add `const cents = yield* approve(claim)` after parsing and pass `cents` to
the bank. The caller now has one more case to handle.

## Four workers, one ledger

At night, Finance posts a feed of parsed claims. Open the ledger once, let
up to four workers use it and close it after the last worker finishes. Pass each
worker's own signal to its write so cancellation reaches the database.

```ts
import { scoped, type ScopeSignal } from '@big-time/yeet'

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
    return yield* postClaims(signal, ledger, claims)
  })
}

async function* postClaims(
  signal: ScopeSignal,
  ledger: Ledger,
  claims: AsyncIterable<Claim>,
) {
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
    // result: Exit<ReviewRequired | Rejected, void>
    yield* result
    posted++
  }
  return posted
}
// postBatch(…) → OutcomePromise<Exit<ReviewRequired | Rejected, number>>
```

`Exit<E, A>` is an `Either` that also accounts for cancellation and cleanup.
If the request is cancelled, the caller can see `Aborted`.

### When two things fail

Suppose claim B needs review and the ledger also fails to close. The
caller gets `Suppressed`. Its `error` is the original `ReviewRequired` for B,
and `suppressed[0]` is the `Rejected` carrying the close failure.

Here `yield* result` stops the batch on the first failed completion. The
scope waits for the workers before closing the ledger. Completed writes
stay posted. To finish the feed instead, inspect each `result._tag`, record
failed claim IDs and keep going.

[Choose a concurrency pattern](docs/concurrency.md) · [Read claims from NDJSON](docs/streams.md#structured-streams) · [Find a stuck release](docs/diagnostics.md)

### What if two ledgers can take the job?

A receipt can leave a child scope. A live connection needs its owner.
Use [`forkFirst`](docs/concurrency.md#take-the-first-success) to fetch a
receipt from competing replicas. Use [`resource.first`](docs/concurrency.md#keep-the-first-working-connection)
to keep a winning connection open for the entire batch.

```ts
import { resource } from '@big-time/yeet'

type Connect = (signal: AbortSignal) => Promise<Ledger>

function replica(open: Connect) {
  return resource(open, (db) => db.close())
}

function postWithReplicas(
  parent: AbortSignal,
  claims: AsyncIterable<Claim>,
  east: Connect,
  west: Connect,
) {
  const available = resource.first([replica(east), replica(west)])
  return scoped(parent, async function* (s) {
    const ledger = yield* s.acquire(available)
    return yield* postClaims(s, ledger, claims)
  })
}
```

The workers stay exactly as they were. The caller now has one more case
to handle, `AllFailed`, with a failure for each replica in input order.
Each batch acquires once, so every worker already uses the same ledger.
Use [`.shared()`](docs/concurrency.md#share-dependencies-across-parallel-acquisitions)
when separate builders need to acquire the same description independently.

[The Second Evening Edition](docs/nightmare-press.md) shows why even a
single working connection can publish the same job twice.

## Choose an import

| Import                         | Use it for                                                                                                             |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `@big-time/yeet/result`        | `left`, `right`, narrowing, and JSON envelopes                                                                         |
| `@big-time/yeet/flow`          | Sequential sync or async generators, guards, and rejection capture                                                     |
| `@big-time/yeet`               | Scoped concurrency, cancellation, resources, and composition helpers                                                   |
| `@big-time/yeet/diagnostics`   | [Inspect pending work and trace cancellation](docs/diagnostics.md)                                                     |
| `@big-time/yeet/stream`        | Bounded bodies, NDJSON, SSE, and incremental text                                                                      |
| `@big-time/yeet/schema`        | [Parsing with a Standard Schema](docs/composition.md#parse-with-an-existing-schema) and validating serialized outcomes |
| `@big-time/yeet/testing`       | [Explore timing, failures and gate orders](docs/testing.md#race-a-retry-against-a-deadline)                            |
| `@big-time/yeet/unplugin/vite` | Compiling supported generators into ordinary branches. [Other adapters](docs/optimizer.md)                             |

If bundle size matters, [measure the imports you use](docs/reference.md#bundle-size).
A minified browser entry exporting only `either` weighs 1,124 bytes gzipped
in the Bun fixture.

## Where to go next

- [Choose how failures travel](docs/composition.md). Recover a missing receipt, collect every form error or try the next supplier.
- [Send a result over the wire](docs/serialization.md). Tell a valid refusal from a malformed response.
- [Measure the cost](docs/benchmarks.md). Compare tracing on and off, or see what the optional optimizer removes.
- [Run a Nightmare](docs/nightmares.md). Replay a duplicate ticket sale, find twelve missing telegrams or restart a refund desk after the bank has already paid.

[Documentation](docs/README.md) · [Testing and replay](docs/testing.md) · [MIT license](LICENSE)
