# Guide

[Yeet](../README.md) lets a TypeScript function say what it can return,
what can fail and which work must finish before the caller gets an answer.
Start with [one expense claim](../README.md#quick-start). Then follow the
same claim into a [batch](../README.md#four-workers-one-ledger) or an
[import](#follow-one-failure-through-an-import).

[What runs a Yeet program?](architecture.md)

## How do I read a flow?

**Read the enclosing function first.** JavaScript's `yield*` delegates to
another iterator. The iterator decides what it yields and what it returns.
The runner decides what to do with a yielded step.

| Where you are                           | What you delegate            | Who handles it                                                                                       |
| --------------------------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------- |
| `either(function* …)`                   | `yield* approve(claim)`      | The runner returns the first failure. Success resumes the function with the amount.                  |
| An async flow                           | `yield* parse(schema, row)`  | The runner waits for a Yeet outcome promise and propagates failure.                                  |
| `resource(function* …)`                 | `yield* database`            | A later acquisition opens the dependency in its owner's scope. Building the description does no I/O. |
| `scoped(async function* (s) …)`         | `yield* s.acquire(database)` | This scope owns the handle and waits for children before releasing it.                               |
| `consume(rows, { async *each(row) … })` | `yield* approve(row)`        | A failed step stops consumption. The next row waits for this callback to finish.                     |

Use `await parse(schema, row)` to **inspect** the outcome here. Use
`yield* parse(schema, row)` to **propagate** it. A third-party
`Promise<Either<E, A>>` needs `yield* await read()`. To start work that
can throw, [delegate a thunk](composition.md#map-a-rejection-with-attempt)
with `yield* attempt(() => read())`.

Calling `acquire(open, close)` or `spawn(task)` prepares a step.
**Delegate it to start the work.** In the [ledger batch](../README.md#four-workers-one-ledger),
`yield* acquire(connect, close)` gives the workers a ledger and
makes the scope responsible for closing it. With `const child = yield* spawn(task)`,
the scope owns the child from launch. Use `await child.join()` to inspect
its outcome or `yield* child.join()` to get its value. A failed child
stops its owner even if you never join it. The signal methods `s.acquire`
and `s.spawn` are aliases. [The scope running the generator](architecture.md#which-signal-owns-the-failure)
owns the work in either spelling.

If a success [contains a promise](composition.md#when-a-success-contains-a-promise),
async delegation waits for that value. Inspecting the outcome keeps the
original promise available.

A [stream](streams.md) yields **items**. Read it with `for await` or
`consume`. A delegated step returns its success to the expression on the
left of `yield*`. Iterating it as a feed would discard that value.

In a generator helper, use `return yield* left(error)`
for early failure. A raw generator's `return left(error)` hands a value
back to its delegator. [Compare the two paths](architecture.md#the-extraction-test).

## Follow one failure through an import

Finance receives three records. The second amount is invalid. The ledger
must close, the third record should stay unread, and the caller needs to
know whether the first write happened. Run this with Yeet and Zod installed.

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
    const db = yield* s.acquire(destination)
    yield* consume(rows(), {
      signal: s,
      async *each(row) {
        const valid = yield* parse(claim, row)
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
  console.log(explain(run.value.snapshot).roots[0])
}
```

The trace records ownership and release. The application events tell you
which rows were posted. To explore different timings, [add gates or virtual
sleeps](testing.md#race-a-retry-against-a-deadline) at the dependencies you
control. See [the newsroom](nightmare-press.md) for a replay that changes
one line of application code while keeping the same decisions.

## Choose a lifetime

| You need                     | One                                            | All                                                                                          | First success                                                                                     |
| ---------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| A value                      | [`either`](composition.md#delegate-or-inspect) | [`all`](composition.md#independent-inputs-with-all-and-collect)                              | [`firstOf`](composition.md#ordered-fallback-with-firstof) tries synchronous alternatives in order |
| Child work with cancellation | [`s.fork`](concurrency.md#scoped-forks)        | [`s.forkAll`](concurrency.md#require-every-result)                                           | [`s.forkFirst`](concurrency.md#take-the-first-success) closes children before delivery            |
| A handle you still need      | [`s.acquire`](concurrency.md#scoped-resources) | [`resource({ east, west })`](concurrency.md#share-dependencies-across-parallel-acquisitions) | [`resource.first`](concurrency.md#keep-the-first-working-connection) keeps the winner open        |

Pass an acquired handle to workers when one caller already owns it.
Use `.shared()` when independent builders need the same dependency in one
scope. Put an acquisition inside a retry attempt to reopen it each time.

## Build a feature

| I want to…                                                   | Start here                                                          |
| ------------------------------------------------------------ | ------------------------------------------------------------------- |
| Check unknown input with a schema I already use              | [Parse and transform](composition.md#parse-with-an-existing-schema) |
| Show every problem on a form                                 | [Accumulate errors](composition.md#accumulate-errors-with-validate) |
| Fall back to a cache for one error                           | [Recover selected tags](composition.md#recover-selected-tags)       |
| Choose between sequential and concurrent work                | [Composition](composition.md)                                       |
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

## Look things up

The [API reference](reference.md) groups exports by job. The [Nightmares](nightmares.md)
are complete programs with assertions. For the full tour, board
[The Last Ferry to Yesterday](nightmare-ferry.md). Bring your receipt.

[Testing and replay](testing.md) · [What’s new in 0.13](releases/v0.13.0.md) · [Release notes](https://github.com/organize/yeet/releases)
