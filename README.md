# yeet

**Structured control flow for TypeScript.** A function can say why it
failed. Its caller can decide what to do about it. When a job has children,
Yeet waits for them before closing the resources they use.

[Guide](docs/README.md) · [Recipes](docs/recipes.md) · [API](docs/reference.md) · [Nightmares](docs/nightmares.md) · [Design](docs/architecture.md)

```sh
npm install @big-time/yeet
```

ESM · TypeScript declarations · zero runtime dependencies · Node 26+ or Bun 1.5.0+

## Quick start

Finance will reimburse a train ticket. A small locomotive requires approval.
Save this as `claim.mts` and run `node claim.mts` or `bun claim.mts`.

```ts
import { either, ensure, left } from '@big-time/yeet'

function submit(cents: number) {
  return either(function* () {
    yield* ensure(cents > 0, () => 'InvalidAmount')
    if (cents > 50_000) return yield* left('NeedsReview')
    return cents / 100
  })
}
// submit(cents) → Either<'InvalidAmount' | 'NeedsReview' | Rejected, number>

console.log(submit(1200)) // Right(12)
console.log(submit(90_000)) // Left('NeedsReview')
```

Read `yield*` as **give me the value, or stop here**. A `Right` lets
the next line run. A `Left` carries its error back to the caller.
TypeScript infers both refusals. An unexpected throw in the generator
becomes a `Left` whose error is tagged `Rejected`.

[Learn to read and write a flow](docs/README.md) · [Open a shared ledger](#four-workers-one-ledger) · [Catch a double print](#stop-the-presses)

## Reimburse a claim

Take the claim from an unknown input to a payment receipt. If the
amount is invalid, the bank should never hear about it. This example
starts a fresh file and uses Zod 4. The next block supplies the bank
and account lookup.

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
    return yield* attempt(() => bank.pay(account, claim.cents))
  })
}
// reimburse(input) → DelegablePromise<Either<InvalidInput | AccountNotFound | Rejected, string>>
```

A `Right` gives `yield*` its value. A `Left` ends the flow and carries its
error to the caller. TypeScript infers the union from the steps you use.

| Step          | Value on success | What can go wrong                                       |
| ------------- | ---------------- | ------------------------------------------------------- |
| `parse`       | Validated claim  | `InvalidInput` with the schema's issues and field paths |
| `findAccount` | Account name     | `AccountNotFound` with the claim ID                     |
| `attempt`     | Payment receipt  | `Rejected` with the original cause                      |

A throw or rejection in the flow also becomes `Rejected`. Use
`yield* reimburse(input)` to continue another async flow with the receipt,
or `await reimburse(input)` to [inspect the outcome](docs/composition.md#delegate-or-inspect).

### Run it

Yeet accepts [Standard Schema v1](docs/composition.md#parse-with-an-existing-schema).
This example uses Zod 4. Run `npm install zod@4`, save the reimbursement
block and the one below in a fresh `pay.mts` file. Run `node pay.mts` or `bun pay.mts`.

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
// decision: Either<InvalidInput | AccountNotFound | Rejected, string>
console.log(JSON.stringify(decision))
// {"_tag":"Right","value":"Paid 1200 cents to Finance"}
```

Try ID `'B'`. Now set `cents` to `0` too. You'll get `InvalidInput`
because the flow stops before the lookup.

### Handle the result

An `Either<E, A>` holds a failure of type `E` or a success of type `A`.
`match` infers each handler's argument. Add a failure to the flow and
TypeScript asks for its handler here.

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
// receipt(input) → Promise<string>
```

## Add a business rule

The schema knows what a claim looks like. Finance decides which claims
need review. Here’s the spending limit from the quick start, ready for
the batch below. Add it to `pay.mts`.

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

## Four workers, one ledger

At night, Finance posts a feed of parsed claims. Open the ledger once
and let up to four workers use it. Each write gets its worker's signal
so cancellation can reach the database.

```ts
import { acquire, scoped, type ScopeSignal } from '@big-time/yeet'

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
    const ledger = yield* acquire(connect, (db) => db.close())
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
    // result: Exit<ReviewRequired, void>
    yield* result
    posted++
  }
  return posted
}
// postBatch(…) → DelegablePromise<Exit<ReviewRequired, number>>
```

The scope running `yield* acquire(…)` owns the connection. Here that's
`postBatch`, so all four workers can share it. The `for await` loop takes one completion
at a time. Inside the loop, `yield* result` stops on the first failure.
The scope waits for the remaining workers before closing the ledger.
Completed writes stay posted.

### When two things fail

Claim B needs review. The ledger also fails to close. What survives?

```text
Left
└─ Suppressed
   ├─ error          ReviewRequired { id: "B" }
   └─ suppressed[0].cause  Rejected { cause: "close failed" }
```

The caller receives the batch's `Exit` after cleanup. It's an `Either`
that also accounts for cancellation and cleanup failures. To finish the
feed despite a refusal, inspect each `result` and record failed claim IDs
instead of delegating every result.

[Follow a rejected row through shutdown](docs/recipes.md#follow-one-failure-through-an-import) · [Find a stuck release](docs/diagnostics.md)

<details>
<summary>What if two ledgers can take the job?</summary>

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
    const ledger = yield* available // ledger: Ledger
    return yield* postClaims(s, ledger, claims)
  })
}
```

The workers stay exactly as they were. The caller now handles `AllFailed`
with a failure for each replica in input order. Each batch acquires once.
Use [`.shared()`](docs/concurrency.md#share-dependencies-across-parallel-acquisitions)
when separate builders need to acquire the same description independently.

</details>

## Stop the Presses

The evening paper is already in the tray. The wire service says `Busy`.
The press jams while flushing. Should the editor try again?

The editor starts the press and waits for the wire. A refusal ends the
attempt before the editor reads the printer’s result. Does it matter
which piece of bad news arrives first?

Each `gate` pauses one operation so the test can try both orders.
Save this as `press.mts` and run `node press.mts` or `bun press.mts`.

```ts
import { acquire, ensure, left, retry } from '@big-time/yeet'
import { checkSchedules, type Controls } from '@big-time/yeet/testing'

async function evening({ signal, gate }: Controls) {
  let copies = 0

  async function* print() {
    const press = yield* acquire(() => ({ print: () => ++copies }), {
      async release() {
        await gate('flush')
        return left({ _tag: 'Jam' })
      },
    })
    return press.print()
  }

  const result = await retry(
    async function* (office) {
      const edition = office.fork(print)
      // edition: Fork<Exit<never, number, { readonly _tag: 'Jam' }>>
      await gate('wire')
      if (copies === 1) return yield* left({ _tag: 'Busy' })
      return yield* edition
    },
    { signal, attempts: 2, on: ['Busy'] },
  )
  return { copies, result }
}

const report = await checkSchedules(evening, ({ copies }) =>
  ensure(copies === 1, () => ({ _tag: 'Reprinted', copies })),
)
console.log(JSON.stringify(report))
// {"_tag":"Right","value":{"runs":2}}
```

The test passes twice. **The print job fails both times.**

| First gate to open | What the editor gets         | Copies |
| ------------------ | ---------------------------- | -----: |
| `wire`             | `Busy` with the jam attached |      1 |
| `flush`            | `Busy` with the jam attached |      1 |

`office.fork(print)` starts immediately. Each attempt waits for its printer.
Until the editor reads the result, the attempt keeps the printer’s cleanup
failure, even if the child has already closed.
That makes the result `Suppressed(Busy, [Rejected(Jam)])`. The retry
policy only retries a plain `Busy`.

A lost receipt is a different problem. The wire may have published the
paper even when the press closed cleanly. [Run the full story](docs/nightmare-press.md)
to see why the edition needs its own idempotency key.

If the bank tells you when to try again, [let each refusal supply its delay](docs/concurrency.md#when-the-bank-tells-you-how-long-to-wait).
A single lookup can return its outcome directly. The [last ferry](docs/nightmare-manifest.md)
shows what happens when the bank accepts a payment and loses the reply.

## Two desks sold ticket number one

One visitor wants her umbrella back. The other insists he checked a grand
piano. Both have a receipt for ticket **1**.

The museum has two desks and one roll of tickets. Each desk reads the next
number, waits for its printer, then advances the roll. Can you make both
desks print the same number?

<details>
<summary>Find the race, compare two traces and repair it</summary>

Save this as `tickets.mts`. Each `gate` gives the test control over when
a desk can continue. `forkAll` starts the two desks and returns their
tickets by name, regardless of who finished first.

```ts
import { ensure, right, scoped } from '@big-time/yeet'
import { checkSchedules, type Controls } from '@big-time/yeet/testing'

function sales({ gate, signal }: Controls) {
  let next = 1
  const desk = (name: string) => async () => {
    await gate(`reserve ${name}`)
    const ticket = next
    await gate(`print ${name}`)
    next++
    return right(ticket)
  }

  return scoped(signal, async function* (s) {
    return yield* s.forkAll({ east: desk('east'), west: desk('west') })
  })
}

// sales(controls) → DelegablePromise<Exit<never, { east: number; west: number }>>

const report = await checkSchedules(
  sales,
  (result) => {
    if (result._tag === 'Left') return result
    const { east, west } = result.value
    return ensure(east !== west, () => ({ _tag: 'Duplicate', ticket: east }))
  },
  { maxContrasts: 8 },
)

if (report._tag === 'Right') console.log(report.value.runs, 'orders passed')
else if (report.error._tag === 'Violation') console.log(report.error.error)
else console.log(report.error)
```

Run `node tickets.mts` or `bun tickets.mts`. Both sales succeeded.
**The check failed.** It reports `{ _tag: 'Duplicate', ticket: 1 }`.

### What changed between a good sale and a bad one?

`maxContrasts: 8` gives Yeet up to eight extra runs to find a passing
order close to the failure. Append this to replay both with tracing on.

```ts
import { formatTrace } from '@big-time/yeet/diagnostics'
import { schedule } from '@big-time/yeet/testing'

if (report._tag === 'Left' && report.error._tag === 'Violation') {
  const failure = report.error
  const passing = failure.contrast?.passing
  if (passing) {
    const a = await schedule(sales, { replay: failure, trace: true })
    const b = await schedule(sales, { replay: passing, trace: true })
    if (a._tag === 'Right' && b._tag === 'Right')
      console.log(formatTrace(a.value, b.value)) // formatTrace(…) → string
  }
}
```

The two timelines first differ here. The minus line is the duplicate
sale and the plus line is the passing run.

```diff
- choose reserve west#1 from [print east#1, reserve west#1]
+ choose print east#1 from [print east#1, reserve west#1]
```

East has read 1. If West reads now, it gets 1 too. If East prints first,
West gets 2. Why should the printer decide when a number is taken?

### Repair the race

Reserve the number before waiting for the printer.

```diff
-    const ticket = next
+    const ticket = next++
     await gate(`print ${name}`)
-    next++
```

Run the file again. Yeet reports **`6 orders passed`**. Those are all the ways to
interleave four gates while each desk reserves before it prints.
The test controls the boundaries you give it. Real printers, network
traffic and arbitrary JavaScript scheduling remain outside the model.

[Replay the original failure against the repair](docs/nightmare-museum.md) ·
[Explore timers, cancellation and dependency failures](docs/testing.md)

</details>

### Did the rewrite change anything?

The Grand Yesterday still hands out one key. The bank sees two charges.
[Compare the paper ledger with its replacement](docs/nightmare-hotel.md)
using `compareSchedules`. Give each version the same order of events and
the same missing bank reply. Print the first difference with
[`formatFailure`](docs/testing.md#read-a-counterexample) without running either version again.

## Where to go next

- [Choose how failures travel](docs/composition.md). Recover a missing receipt or try the next supplier.
- [Read an NDJSON feed](docs/streams.md#structured-streams). Stop pulling when the owner cancels.
- [Send a result over the wire](docs/serialization.md). Tell a valid refusal from a malformed response.
- [Measure the cost](docs/benchmarks.md). Compare tracing, resource ownership and schedule search.
- [Run a Nightmare](docs/nightmares.md). Find twelve missing telegrams, recover a ferry refund or rescue a pair of mittens at midnight.

[Recipes](docs/recipes.md) · [Release notes](docs/releases) · [Testing and replay](docs/testing.md) · [MIT license](LICENSE)
