[Guide](README.md) · [API reference](reference.md) · [Nightmares](nightmares.md) · [Design](architecture.md)

# Recipes

Pick a job below or [follow one bad row](#follow-one-failure-through-an-import)
from the feed to the ledger. If you have a failure in front of you,
[jump to troubleshooting](#investigate-a-problem).

## Build a feature

| I want to…                                                   | Start here                                                          |
| ------------------------------------------------------------ | ------------------------------------------------------------------- |
| Check unknown input with a schema I already use              | [Parse and transform](composition.md#parse-with-an-existing-schema) |
| Show every problem on a form                                 | [Accumulate errors](composition.md#accumulate-errors-with-validate) |
| Fall back to a cache for one error                           | [Recover selected tags](composition.md#recover-selected-tags)       |
| Get a child’s answer from a fork handle                      | [Inspect or propagate](#why-did-await-give-me-a-handle)             |
| Write a helper that stops on failure                         | [Choose between `yield` and `yield*`](#which-yield-goes-here)       |
| Choose between sequential and concurrent work                | [Choose a lifetime](#choose-a-lifetime)                             |
| Commit only after a ticket prints                            | [Commit and rollback](#commit-after-the-ticket-prints)              |
| Retry a busy service within one time budget                  | [Deadlines and retries](concurrency.md#deadlines-and-retries)       |
| Keep a shared connection open until the last worker finishes | [Resource ownership](concurrency.md#scoped-resources)               |
| Process a large feed without starting every job at once      | [Bounded workers](concurrency.md#bounded-workers)                   |
| Read a response, NDJSON or server-sent events                | [Streams and bytes](streams.md)                                     |
| Validate a result received from another service              | [Serialization and schemas](serialization.md)                       |

## Investigate a problem

- **A race is hard to reproduce.** [Shrink the input and schedule](testing.md#shrink-a-failing-schedule), then replay the failure.
- **The request won’t finish.** [Inspect pending work](diagnostics.md) and find the child, reader or disposer still holding the door.
- **Cleanup failed too.** [Read the primary failure and release errors](diagnostics.md#which-failure-escaped).
- **The build left a generator in place.** [Ask the optimizer why](optimizer.md#why-a-call-stayed-on-the-runtime).
- **A hot loop looks expensive.** [Measure it](benchmarks.md) and [configure the optimizer](optimizer.md#configuration).

## Choose a lifetime

| You need                     | One                                            | All                                                                                          | First success                                                                                     |
| ---------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| A value                      | [`either`](composition.md#delegate-or-inspect) | [`all`](composition.md#independent-inputs-with-all-and-collect)                              | [`firstOf`](composition.md#ordered-fallback-with-firstof) tries synchronous alternatives in order |
| Child work with cancellation | [`s.fork`](concurrency.md#scoped-forks)        | [`s.forkAll`](concurrency.md#require-every-result)                                           | [`s.forkFirst`](concurrency.md#take-the-first-success) closes children before delivery            |
| A handle you still need      | [`acquire`](concurrency.md#scoped-resources)   | [`resource({ east, west })`](concurrency.md#share-dependencies-across-parallel-acquisitions) | [`resource.first`](concurrency.md#keep-the-first-working-connection) keeps the winner open        |

Pass an acquired handle to workers when one caller already owns it.
Use `.shared()` when independent builders need the same dependency in one
scope. Put an acquisition inside a retry attempt to reopen it each time.

## Why did await give me a handle?

The mailroom can print a shipping label while you assign a ticket.
A fork starts the printer immediately. An async helper can return the
handle without waiting for the label.

```ts
import { right, scoped } from '@big-time/yeet'

const parcel = await scoped(async function* (office) {
  async function startLabel() {
    return office.fork(() => right('FRAGILE'))
  }

  const job = await startLabel() // job: Fork<Exit<never, 'FRAGILE'>>
  const ticket = 17
  const label = yield* job
  return { ticket, label }
})
// parcel: Exit<never, { readonly ticket: 17; readonly label: 'FRAGILE' }>
```

| You have                       | You want                           | Write                  |
| ------------------------------ | ---------------------------------- | ---------------------- |
| A fork in a sync or async task | Its exit as the task result        | `return job`           |
| A fork                         | Its value, propagating failure     | `yield* job`           |
| A fork                         | Its entire result, to inspect here | `await job.join()`     |
| A spawned child                | Its value, propagating failure     | `yield* child.join()`  |
| A pending Yeet result          | The result, to inspect here        | `await pending`        |
| A plain promise of an `Either` | Its value, propagating failure     | `yield* await pending` |

`await job` gives you the same handle. `job.join()` claims a fork's result
immediately. A [spawned dependency](concurrency.md#start-a-child-with-typed-failures)
can still stop its owner even after you join it.

## Which yield goes here?

Suppose you’re processing a feed of receipts. First find the line that
runs the generator. That tells you who sees what you yield.

| Inside                       | Write                                | What happens                                                    |
| ---------------------------- | ------------------------------------ | --------------------------------------------------------------- |
| A generator producing rows   | `yield row`                          | The reader gets one item and decides when to ask for another.   |
| An `either` or `scoped` flow | `const amount = yield* approve(row)` | A refusal ends the flow. A success supplies the amount.         |
| An extracted generator       | `return yield* left(error)`          | The failure reaches the runner, even through another generator. |
| A resource builder           | `const db = yield* database`         | The scope opening the builder owns the connection.              |
| A `consume` callback         | `yield* parse(schema, row)`          | A bad row stops consumption and closes the source.              |

If you write `return left(error)` in a raw generator helper, the caller
can receive the failure as a successful return value. [Follow the two
paths](architecture.md#the-extraction-test) if a refactor changed what
your caller sees.

## Commit after the ticket prints

The purser can try again if the ledger is busy. The printer must finish
flushing before the ledger commits. Give the printer its own scope and
delegate the result. A jam skips the commit and the outer scope rolls back.

```ts
import { acquire, retry, scoped, type Either } from '@big-time/yeet'

type Busy = { _tag: 'Busy' }
type Jam = { _tag: 'Jam' }
type Stuck = { _tag: 'Stuck' }

type Ledger = {
  commit(): Either<Busy, number>
  rollbackUnlessCommitted(): Either<Stuck, void>
}

function bookCabin(
  open: () => Ledger,
  printTicket: (id: number) => { flush(): Either<Jam, void> },
) {
  return retry(
    async function* (owner) {
      const ledger = yield* acquire(open, {
        release: (tx) => tx.rollbackUnlessCommitted(),
      })

      yield* scoped(owner, async function* () {
        yield* acquire(() => printTicket(17), { release: (job) => job.flush() })
      })

      return yield* ledger.commit()
    },
    { attempts: 2, on: ['Busy'] },
  )
}
// bookCabin(…) → DelegablePromise<Exit<Busy, number, Jam | Stuck>>
```

Here `printTicket` starts a print job. The printer deduplicates tickets
by booking number. `Busy` guarantees that no payment moved. Only a clean
rollback permits a second attempt. A failed rollback keeps `Busy` and
`Stuck` together in `Suppressed`. If a reply can go missing after payment,
[keep the same payment key](nightmare-hotel.md) across attempts.

## Follow one failure through an import

Finance receives three records. The second amount is invalid. The ledger
must close, the third record should stay unread, and the caller needs to
know whether the first write happened. Run this in a fresh file with Yeet and Zod 4 installed.

```ts
import { resource, scoped } from '@big-time/yeet'
import { parse } from '@big-time/yeet/schema'
import { consume } from '@big-time/yeet/stream'
import { z } from 'zod'

const claim = z.object({ id: z.string(), cents: z.int().positive() })
const events: string[] = []

async function* rows() {
  try {
    for (const [id, cents] of [
      ['A', 50],
      ['B', -1],
      ['C', 30],
    ] as const) {
      events.push(`read ${id}`)
      yield { id, cents }
    }
  } finally {
    events.push('stop reading')
  }
}

const ledger = resource(() => ({
  post(id: string) {
    events.push(`post ${id}`)
  },
  [Symbol.dispose]() {
    events.push('close ledger')
  },
}))

function importClaims(parent: AbortSignal, destination = ledger) {
  return scoped(parent, async function* (s) {
    const db = yield* destination
    yield* consume(rows(), {
      signal: s,
      async *each(row) {
        const valid = yield* parse(claim, row)
        // valid: { id: string; cents: number }
        db.post(valid.id)
      },
    })
  })
}

const result = await importClaims(new AbortController().signal)
// events → ['read A', 'post A', 'read B', 'stop reading', 'close ledger']
```

The schema owns the amount rule. `parse` returns `InvalidInput` with the
path `['cents']`. The row callback propagates it to `consume`, which closes
the source. The scope then disposes the ledger. **A is still posted.**
If the import must be atomic, put the writes inside a
[transaction](concurrency.md#compose-reusable-resources).

Try throwing from `Symbol.dispose`. The result becomes `Suppressed`.
The original input error remains primary and the thrown cause appears in
a secondary `Rejected`. Use a [typed release](concurrency.md#return-a-failure-from-release)
if the caller can act on a particular close failure.

To see the order yourself, append this block. It reruns the import with a
fresh source and ledger. A real write needs a test double before replay.

```ts
import { explain } from '@big-time/yeet/diagnostics'
import { schedule } from '@big-time/yeet/testing'

events.length = 0
const run = await schedule(async ({ signal }) => importClaims(signal), {
  trace: true,
})
if (run._tag === 'Right' && run.value.snapshot) {
  const report = explain(run.value.snapshot) // report: TraceExplanation
  console.log(report.roots[0])
}
```

The trace records ownership and release. The application events tell you
which rows were posted. To explore different timings, [add gates or virtual
sleeps](testing.md#race-a-retry-against-a-deadline) at the dependencies you
control. See [the newsroom](nightmare-press.md) for a replay that changes
one line of application code while keeping the same decisions.
