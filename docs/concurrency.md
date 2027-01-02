[Guide](README.md) · [Recipes](recipes.md) · [API reference](reference.md)

# Cancellation and structured concurrency

A scope owns work until it finishes. If a request ends halfway through a
batch, its children have to stop using the ledger before the ledger closes.
The caller gets the result after that cleanup.

## Choose a lifetime

| What needs to happen?                                                   | Use                                                     |
| ----------------------------------------------------------------------- | ------------------------------------------------------- |
| Cancel a lookup when the request ends                                   | [`scoped`](#start-a-scope)                              |
| Give the whole job a budget                                             | [`deadline` and `retry`](#deadlines-and-retries)        |
| Decide locally what to do with one child's failure                      | [`fork`](#scoped-forks)                                 |
| Stop the job if a background task fails                                 | [`spawn`](#start-a-child-with-typed-failures)           |
| Release a resource after its last user finishes                         | [`acquire`](#scoped-resources)                          |
| Keep the first working connection open                                  | [`resource.first`](#keep-the-first-working-connection)  |
| Require every result, take the first success or accept the first answer | [`forkAll`, `forkFirst` and `forkRace`](#run-a-group)   |
| Limit concurrent work on a feed                                         | [`forkEach`](#bounded-workers)                          |
| Give several readers the same input                                     | [`broadcast`](#broadcast-one-source-to-named-consumers) |
| Take turns across ready inputs                                          | [`select`](#the-reviewer-gets-a-turn)                   |

## Start a scope

Pass a parent signal to tie its lifetime to a request. In this example the
ledger client returns `Promise<Either<LedgerError, Receipt>>`.

```ts
import { scoped } from '@big-time/yeet'

const result = await scoped(request.signal, (signal) =>
  ledger.readReceipt(claimId, signal),
)
// Exit<LedgerError, Receipt>
```

For one operation, return an `Either` or a fork handle from a synchronous
or async callback. The scope awaits a promised success value and turns
a thrown or rejected operation into `Rejected`. For several dependent
steps use an async generator and `yield*`. Returning a `Left` from inside
a generator would put it in the success slot of a nested `yield*`.

A cache hit can return immediately even when a miss needs a promise.
The scope infers the success and failure from both branches.

```ts
import { left, right, scoped } from '@big-time/yeet'

const cache = new Map([['C9', 700]])
function readFare(id: string) {
  const cents = cache.get(id)
  return cents === undefined
    ? Promise.resolve(left({ _tag: 'Missing', id }))
    : right(cents)
}

const fare = await scoped(() => readFare('C9'))
// fare: Exit<{ readonly _tag: 'Missing'; readonly id: string }, number>
```

The callback receives its own `ScopeSignal`. Pass it directly to I/O
or use its methods to start child tasks. Yeet keeps the native signal
and binds eager operations on first access, so `const { fork } = signal`
keeps the original owner. These methods are inherited, non-enumerable
properties. Use `'fork' in signal` when testing for their presence.

Awaiting the runner or `job.join()` gives you an `Exit<E, A>`. A success carries `A`.
The error union includes domain refusals, cancellation (`Aborted`) and
defects (`Rejected`). A failed release gives `CleanupFailed` after success
or `Suppressed` alongside a primary failure. A parent signal can carry a reason of any
type, so `Aborted.reason` starts as `unknown`.

## Deadlines and retries

Give the whole receipt lookup one second, including any wait between
attempts. Pass the outer signal into `retry` and the fresh attempt signal
into the ledger. Here `readReceipt` can return `Busy` or `Missing`.

```ts
import { deadline, retry } from '@big-time/yeet'

const result = await deadline({ ms: 1000, signal: request.signal }, (signal) =>
  retry((child) => ledger.readReceipt(claimId, child), {
    signal,
    attempts: 3,
    on: ['Busy'],
    backoffMs: 50,
  }),
)
// result: Exit<Busy | Missing | Timeout, Receipt>
```

`attempts` includes the first call. Each attempt owns a new scope.
After a plain `Busy`, yeet joins the children and releases the resources
before waiting 50 ms. Cancellation interrupts the wait. The last allowed
attempt returns its own outcome. A `Missing` ends the loop immediately,
as do `Rejected`, `Aborted`, `CleanupFailed`, `Suppressed`, `AllFailed` and `ChecksFailed`.
A failed release stops retries even when its tag matches `on`. The body
may already have completed a write. Only retry work that is safe
to repeat. A scope cannot undo a write that reached the ledger.

A release that returns `left({ _tag: 'Busy' })` produces `CleanupFailed`.
Only a bare `Busy` is retryable. Wrapping the error in a new `left` or
[decoding it](serialization.md#scoped-results) preserves that decision.

### How long does each attempt get?

The kitchen gets 350 ms to answer each request. Hand the attempt signal to
the HTTP client. If the first request times out, the courier waits 50 ms
after cleanup, then tries once more with a fresh signal.

```ts
import { attempt, retry } from '@big-time/yeet'

function checkMenu(url: URL, parent: AbortSignal) {
  return retry(
    async function* (signal) {
      const response = yield* attempt(() => fetch(url, { signal }))
      return response.status
    },
    { signal: parent, attempts: 2, attemptMs: 350, on: { Timeout: () => 50 } },
  )
}
// checkMenu(…) → DelegablePromise<Exit<Timeout, number>>
```

`attemptMs` adds `Timeout` to the possible failures. Include it in `on` to
retry it. The budget resets on each attempt and excludes backoff.
For both limits, pass the signal from an outer `deadline` as the parent.
That clock keeps ticking while the courier waits.

The deadline timer starts before the body. Expiry aborts the scope with
`{ _tag: 'Timeout', ms: 1000 }`. A parent that cancels first produces
`Aborted` with its original reason. Zero milliseconds skips the body.
Once the scope begins closing, the timer cannot replace the outcome.
If expiry wins and a release fails, `Suppressed` keeps `Timeout` as its
primary error.

Cancellation is cooperative. A pending read that ignores the signal can
delay return indefinitely. Allow time for cleanup even when every read
cooperates. Delays must be integer milliseconds from 0 to 2,147,483,647.
The attempt count must be a positive safe integer. Invalid budgets return
`Left<Rejected>` with a `RangeError` cause before the body starts.

`ms`, `attemptMs`, `backoffMs` and the scheduler’s `sleep` also accept a native or
polyfilled `Temporal.Duration`. For example, replace `ms: 1000` above with
`ms: Temporal.Duration.from({ seconds: 1 })`. Yeet calls
`.total('millisecond')` once per input. A day counts as 24 hours.
Years, months and weeks need a calendar reference, so convert them
relative to a date before passing a budget. Fractional milliseconds
are rejected. `Timeout.ms`, traces and replay decisions stay numeric.

[Run the receipt example](../examples/receipt-recovery.mts) to see a
busy connection released before the second lookup and a missing receipt
[recovered from cache](./composition.md#recover-selected-tags).

### When the bank tells you how long to wait

The cashier says “come back in ten milliseconds.” The rate limiter gives
you a time instead. Let each refusal supply its own delay.

```ts
import { left, retry, right, type FailureHandlers } from '@big-time/yeet'

type Busy = { _tag: 'Busy'; retryAfter: number }
type Limited = { _tag: 'Limited'; resetAt: number }

function bankDelays(now: () => number) {
  return {
    Busy: ({ retryAfter }) => retryAfter,
    Limited: ({ resetAt }) => Math.max(0, resetAt - now()),
  } satisfies FailureHandlers<Busy | Limited, number>
}

function readBalance(now: () => number, signal: AbortSignal) {
  let calls = 0

  return retry(
    async function* (attempt) {
      calls++
      if (calls === 1)
        return yield* left<Busy>({ _tag: 'Busy', retryAfter: 10 })
      if (calls === 2)
        return yield* left<Limited>({ _tag: 'Limited', resetAt: now() + 5 })
      return yield* attempt.fork(() => right(17))
    },
    {
      attempts: 3,
      signal,
      on: bankDelays(now),
    },
  )
}
// readBalance(…) → DelegablePromise<Exit<Busy | Limited, 17>>
```

Pass `Date.now` for wall time. In a [scheduled test](testing.md#race-a-retry-against-a-deadline),
pass the scheduler's `now` and use its `signal` as the retry parent so
the timer and the bank share a clock.

Each handler runs synchronously after the attempt closes, only when
another attempt is available. Return integer milliseconds or a
`Temporal.Duration`. Zero retries immediately. Omit a tag to pass that
failure through. A thrown handler or an invalid delay produces `Rejected`.
Choose either a handler map or a list of tags with a shared `backoffMs`.

Inline handlers infer their payloads from the worker. To share the policy
between workers, give the extracted handlers their input types once.
Here `satisfies FailureHandlers<Busy | Limited, number>` does that for both
delays. TypeScript still infers `attempt` as a `ScopeSignal` and checks
each worker's payloads against the policy, including direct forks.

## Scoped forks

When a fork is the whole job, return its handle. The scope claims it,
waits for the children to close and delivers the exit. For example, two
printers race to claim the evening edition. The loser must put down its
stapler before the winner can go to press.

```ts
import { right, scoped } from '@big-time/yeet'

const claim = async <Site extends string>(site: Site, signal: AbortSignal) => {
  await Promise.resolve()
  signal.throwIfAborted()
  return right(site)
}

const printer = await scoped((s) =>
  s.forkRace([
    (worker) => claim('east', worker),
    (worker) => claim('west', worker),
  ]),
)
// printer: Exit<never, 'east' | 'west'>
```

A sync or async callback can return a handle from `fork`, `forkAll`,
`forkFirst`, `forkRace` or `broadcast` directly. This works in `scoped`,
`deadline`, `retry` and child tasks passed to `fork`, `spawn`, `forkAll`,
`forkFirst`, `forkRace` and `forkEach`. Use an async generator when
you need another step, such as opening a resource or recovering a failure.

In [the ferry](nightmare-ferry.md#the-archivist-has-gone-for-a-stamp),
one child looks for a working register while another waits for a stamp.

```ts
import { left, right, scoped } from '@big-time/yeet'

const quay = () => left('Submerged')
const national = () => right(700)
const waitForStamp = async () => right('stamped')

const boarding = await scoped((worker) =>
  worker.forkAll([(desk) => desk.forkFirst([quay, national]), waitForStamp]),
)
// boarding: Exit<AllFailed<[ExitError<'Submerged'>, ExitError]>, [700, 'stamped']>
```

The worker claims a synchronous return immediately. For an async task it
waits for the callback to finish, then claims the returned fork. Both
forms preserve the race order of `return job.join()` in the same callback.

Inline tasks preserve literal results. A separately declared generator may
already have widened `'east'` to `string` before Yeet sees it. Give the
helper a return type or use `as const` at that return site if the distinction
matters. Inline generator returns can also infer readonly tuples and objects.
Use a typed local when the caller should receive a mutable collection.

Use `signal.fork(task)` to start work now and decide how to handle its
exit later. For example, start a quote before reading the order. A missing
quote is recoverable. A missing order stops the job. Here `loadQuote`
returns either a `Quote` or a refusal tagged `Unavailable`.

```ts
const invoice = await scoped(async function* (s) {
  const quote = s.fork(loadQuote) // quote: Fork<Exit<Unavailable, Quote>>
  const order = yield* loadOrder(s)
  const rate = yield* recover(quote.join(), {
    Unavailable: () => cachedQuote(order),
  })
  return price(order, rate)
})
```

If the order fails, the scope still joins the quote. Even if the quote
already finished, an unread failed release follows the order failure as
a `Rejected` cause. The scope can report this without adding the quote's
domain errors to the order's type. An ordinary unread refusal stays local.

A task can return an `Either`, a promise of one, or an async generator.
Use a generator when the child needs several steps or owns a resource.

```ts
const result = await scoped(async function* (signal) {
  const request = signal.fork(async function* (child) {
    const db = yield* acquire(connect, (db) => db.close())
    const user = yield* await db.findUser(id, child)
    return user.name
  })

  return yield* request
})
// result: Exit<ConnectError | FindUserError, string>
```

The child owns the connection. The parent can inspect the result only
after the child has closed it. The generator returns a plain value.
Use `return yield* outcome` to propagate a result. Its delegated
failures contribute to the task's error type. The same rules apply to `spawn`, `forkAll`,
`forkFirst`, `forkRace` and `forkEach`. A separate `scoped(child, …)`
is useful when a resource must close partway through a longer task.

### Passing a fork through an async helper

`fork`, `forkAll`, `forkFirst`, `forkRace` and `broadcast` return handles.
An ordinary async helper can pass a live handle to its caller. Only the
final return from a scope or child task tells Yeet to join it.

```ts
import { right, scoped, type ScopeSignal } from '@big-time/yeet'

async function start(desk: ScopeSignal) {
  return desk.fork(() => right(700))
}

const fare = await scoped(async (desk) => {
  const job = await start(desk) // job: Fork<Exit<never, 700>>
  return job
})
// fare: Exit<never, 700>
```

Here `await start(desk)` gives the caller the handle. Returning it from
the callback gives the scope the exit. Use `right(job)` to return the
handle as data. The owner still closes its children before it exits.

The following press can finish before the editor decides whether to
use its result.

```ts
import { acquire, left, retry } from '@big-time/yeet'

let copies = 0
const edition = await retry(
  async function* (office) {
    async function start() {
      return office.fork(async function* () {
        yield* acquire(() => 'press', { release: () => left({ _tag: 'Jam' }) })
        return ++copies
      })
    }

    const job = await start()
    // job: Fork<Exit<never, number, { readonly _tag: 'Jam' }>>
    // The wire answers on the next turn, after the press has closed.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    if (copies === 1) return yield* left({ _tag: 'Busy' })
    return yield* job
  },
  { attempts: 2, on: ['Busy'] },
)
// One copy. Busy carries the jam as a suppressed failure.
```

If the wire refuses, the office still owns any unread failure to flush
the press. An async helper can safely hand the editor a running job.
The editor chooses when to claim it.

Use `yield* job` to propagate failure or `await job.join()` to inspect
the exit. A bare `await job` returns the handle immediately, even
if the child is still working. `Promise.all([job])` also preserves the
handle. Pass `job.join()` to `recover`, `all` or a promise consumer
when you want the exit.

Calling `join()` claims the result immediately. Repeated calls return the
same native promise. Delegation claims it on the first iterator
pull. Closing an unpulled iterator leaves the result unread.
Discarding a claimed exit can still hide a failed release.

The [press](nightmare-press.md#when-the-wire-is-busy) demonstrates why
the handoff matters. A scope waits for active children during shutdown
even if a caller requested their results earlier.

Use **`yield* spawn(task)`** when a child failure must immediately
cancel the parent and siblings, even while the parent awaits another task.
On normal return, short-circuit, throw, or parent abort, the scope cancels
and joins outstanding children before settling. A child that has already
failed can still be closing when the body returns. Its failure survives
the join, even when `yield* spawn(task)` is the body's last statement.
Cancellation caused by normal shutdown alone leaves a successful result intact.

If cleanup fails while the scope is unwinding, Yeet keeps the original cause.
Secondary entries are `Rejected` unless a typed release contributes a failure.

```ts
type Suppressed<Primary, Cause> = {
  readonly _tag: 'Suppressed'
  readonly error: Primary
  readonly suppressed: Incidents<Cause>
}
```

So a first `Left` still wins, but a sibling socket that throws while closing is
not tossed into the tall grass. If a `forkFirst` or `forkRace` winner was a
`Right` and a loser rejects during abort cleanup, the scoped operation returns
that cleanup failure as `Left<CleanupFailed<Rejected>>`.

Suppose a helper recovers a child's `Missing` by returning a guest account.
If the child's connection also fails to close, the helper receives
`Suppressed` with `Missing` in `error`. The `Missing` handler only matches
a direct failure. Moving that helper into `spawn`, a `forkEach` worker or
an async resource builder preserves this distinction in the inferred type. A new
release in the enclosing scope can still fail with its own `Missing`.

Delegate a fork handle with `yield*` to include its failures in the enclosing
generator's type. For work whose value you may never read, use `spawn`.

### Start a child with typed failures

Lease renewal runs alongside a report. Losing the lease can stop the report,
so the caller needs to handle `LeaseLost` even though renewal has no value
to contribute.

```ts
const report = await scoped(request.signal, async function* (signal) {
  yield* spawn((child) => renewLease(job.id, child))
  return yield* await writeReport(job, signal)
})
// report: Exit<LeaseLost | WriteError, Report>
```

Delegating with `yield*` starts the child and returns a handle while the
child runs. Calling `spawn` alone creates a lazy operation. To read a
child's value later, keep its handle:

```ts
const quote = await scoped(async function* (signal) {
  const rates = yield* spawn((child) => fetchRates(invoice.currency, child))
  // rates: Child<Exit<RateError, Rates>>
  const items = yield* await loadLineItems(invoice.id, signal)
  return price(items, yield* rates.join())
})
```

Each `join()` returns the same promise. The scope owns cancellation and
cleanup whether you join explicitly or leave the handle unused.

## Scoped resources

`yield* acquire(factory, release)` opens the resource when the
generator reaches that line. In this example the connection belongs to the job
and the transaction must finish rolling back before the connection closes.

```ts
const result = await scoped(async function* () {
  const conn = yield* acquire(
    (signal) => pool.connect({ signal }),
    (conn) => conn.release(),
  )

  const transaction = yield* acquire(
    (signal) => beginTransaction(conn, signal),
    (transaction) => transaction.rollbackUnlessCommitted(),
  )

  return yield* await checkout(transaction)
})

// inferred:
// Exit<ConnectError | TransactionError | CheckoutError, Receipt>
```

Import `acquire` and `spawn` from `@big-time/yeet`. Delegate an existing
resource with `yield* description`. The scope driving `yield*`
owns the work, even if a callback captured a different signal. To give
a lease or monitor to the parent, delegate there before starting the child.
A manual iterator pull produces an inert request. Use `yield* acquire(open, close)`
or `const child = yield* spawn(task)` to start work. Delegate each request
once. For repeated opens, keep a resource description. For repeated joins,
keep the task handle. Reusing an exhausted request produces `Rejected`.

Register cleanup while the scope is running. If a delegated failure or
cancellation sends the runner through `finally`, it can still await existing
work. A new `yield* acquire(…)`, `yield* description` or `yield* spawn(…)`
cannot start during that forced close. The original failure stays primary,
with a `Rejected` carrying a `TypeError` in its suppressed list.
[Why the runner keeps closing](architecture.md#what-can-a-failed-generator-still-do).

The factory may return a raw value, an `Either`, a promise, or a promised
`Either`. An already-aborted scope skips the factory. Throws during acquisition
become typed failures. An unstarted request can outlive the function or scope that
created it. Its factory receives the signal of the scope that delegates it.
An open handle stays with its original owner. Scope teardown joins any factory already in flight
and releases its resource even if it opened after cancellation.

For a factory returning `right(pending)`, direct acquisition and a reusable
description both deliver the resolved value. This also holds inside
another resource builder. The release callback still receives the original
`pending` object. The scope registers it before waiting, so a rejection
or cancellation still runs cleanup. For a release that needs the resolved
handle, resolve it inside the factory before returning `right(handle)`.
See [promises as data](composition.md#when-a-success-contains-a-promise).

If the resource already knows how to close itself through `Disposable` or
`AsyncDisposable`, no release callback is needed:

```ts
const result = await scoped(async function* () {
  const writer = yield* acquire((child) => openWriter(path, child))
  return yield* await writeReport(writer)
})
// result: Exit<OpenError | WriteError, Report>
```

This is particularly handy for streamed output. The writer stays open while
bounded child work is still bringing in events, then closes after the last
child has found its way home.

```ts
const result = await scoped(async function* (signal) {
  const writer = yield* acquire(
    (signal) => openEventWriter(response, signal),
    (writer) => writer.close(),
  )

  for await (const { result } of signal.forkEach(
    toolCalls,
    { concurrency: 4 },
    (call, signal) => runTool(call, signal),
  )) {
    writer.write(yield* result)
  }

  return 'complete' as const
})

// inferred: Exit<WriterError | ToolError, 'complete'>
```

Native `using` and `await using` release the resource at the end of the
current block. Choose `acquire` when children can still be using it
while the block unwinds. Give a handle one owner. Binding an acquired
disposable with `await using` registers it a second time. For a helper
that builds several handles locally, see [transferring a stack](architecture.md#build-locally-and-hand-off-once).

The scope cancels and joins its children, then releases its own resources in
reverse order. A cleanup rejection after success gives the caller a
`Left<CleanupFailed<Rejected>>`. If cleanup fails after a domain failure, `Suppressed.error`
holds the domain error and `Suppressed.suppressed` contains the cleanup defects.
For example, after narrowing to `Suppressed`, a caller can narrow its
`error` field to the checkout error raised by the body or to either
acquisition error.

The [ownership test](../src/scope-ownership.test.ts) shares one connection
across four workers. Each worker uses the connection during teardown.
Poisoning it early makes the remaining workers report a cleanup failure.

Cancellation remains cooperative. A factory that ignores its signal and never
settles can keep the scope waiting forever.

### Return a failure from release

Use `acquire(open, close)` for a callback returning `void` or a promise of
`void`. The scope awaits each callback in reverse acquisition order. For a callback returning `Either<Release, void>` directly
or in a promise, use `acquire(open, { release: close })`. Here a writer
accepts a record but fails to flush it.

```ts
import { acquire, left, right, scoped } from '@big-time/yeet'

const saved = await scoped(async function* () {
  const writer = yield* acquire(() => right({ id: 7 }), {
    release: async ({ id }) => left({ _tag: 'FlushFailed', id }),
  })
  return writer.id
})
// inferred: Exit<never, number, { readonly _tag: 'FlushFailed'; readonly id: number }>
```

The caller receives `Left(CleanupFailed)`. Inspect `failures[0].cause` for
`FlushFailed`. If the body
already failed, that failure stays primary and `FlushFailed` appears in
`suppressed`. A successful typed release returns `right(undefined)`.
Native disposers follow JavaScript disposal rules and ignore returned outcomes.

Releases run in reverse acquisition order. The report lists native disposal
defects first, then returned failures, each in acquisition order. A joined
child's exit retains its domain errors. When the parent collects cleanup from
a cancelled sibling or an outstanding child during shutdown, the child's
error type can be absent from the parent's union. The parent preserves those
release errors as `Rejected` causes.

The final `Exit` type parameter describes typed release causes. By default
only `Rejected` can appear in an incident. An acquisition or body failure can be primary
without becoming a possible release failure. See [decoding an exit](serialization.md#scoped-results)
for validating typed cleanup across a process boundary.

A printer can return a copy count and still fail to flush. Its body has
no domain refusal. The jam belongs only to the release type.

```ts
import { left, resource, scoped } from '@big-time/yeet'

const jam = { _tag: 'Jam' } as const
const press = resource(() => ({ print: () => 1 }), {
  release: () => left(jam),
})

const edition = await scoped(async function* () {
  const printer = yield* press
  return printer.print()
})
// Exit<never, 1, typeof jam>
```

### Compose reusable resources

Use `yield* acquire(open, close)` for a single request. Use `resource` when you
want a description you can reuse, share or race. Write `yield* database`
wherever you need the handle. The same line works in a synchronous
resource builder, an async builder and a scoped async generator.

```ts
import { left, resource, right, scoped } from '@big-time/yeet'

const events: string[] = []
const database = resource(async () => ({
  name: 'ledger',
  async [Symbol.asyncDispose]() {
    events.push('disconnect')
  },
}))

const transaction = resource(function* () {
  const db = yield* database
  return yield* resource(() => right({ name: db.name, committed: false }), {
    release: (tx) => {
      events.push('rollback')
      return tx.committed ? right(undefined) : left({ _tag: 'RollbackFailed' })
    },
  })
})

const posted = await scoped(async function* () {
  const tx = yield* transaction
  events.push(tx.name)
  return 42
})
// posted: Exit<never, 42, { readonly _tag: 'RollbackFailed' }>
// events: ['ledger', 'rollback', 'disconnect']
```

The example simulates a failed rollback. The caller receives
`Left(CleanupFailed)` with a `RollbackFailed` incident after disconnect. If opening the transaction fails,
the database still closes. If the body fails too, the release follows the
[same suppression rules](#return-a-failure-from-release) as a direct acquisition.

A disposable factory can return a `Disposable`, an `AsyncDisposable` or
an outcome containing one, directly or through a promise. It receives
the owning signal and runs only on acquisition. The scope prefers
`Symbol.asyncDispose` when both methods exist. A factory returning a generator directly, synchronous or async, describes
a builder. To acquire the generator itself as a disposable reader, write
`resource(() => right(rows()))`.

The transaction description uses a synchronous generator. Its open and release callbacks
can be async. Delegate descriptions or synchronous `Either` checks with
`yield*`. Return the handle itself. By default each use opens fresh resources. The owning scope registers each
successful acquisition immediately and releases them in reverse order
after children finish.

### Keep the owner visible

A helper can open a lease without taking a signal. Delegating the helper
keeps the lease alive in the caller's scope, so a failed release still
appears in its result.

```ts
import {
  acquire,
  left,
  resource,
  scoped,
  spawn,
  type Either,
  type ScopeSignal,
} from '@big-time/yeet'

async function* openLease() {
  return yield* acquire(() => 'east', {
    release: () => left({ _tag: 'Jammed' }),
  })
}

const result = await scoped(async function* () {
  const lease = yield* openLease()
  return lease.length
})
// result: Exit<never, number, { readonly _tag: 'Jammed' }>
// The body succeeds, then the scope reports CleanupFailed.
```

To handle the release locally, delegate `openLease()` inside a fork,
return data, and inspect the joined outcome with `await` or `recover`.
Sequential `either` and generator callbacks in `consume` reject helpers
that delegate `acquire` or `spawn`. Use a scoped `for await` loop when
processing items needs the surrounding owner.

For a reusable description with a background task, pass an async generator to `resource`.
The builder runs on acquisition. Its caller owns both the lease and the
monitor. Returning from the builder leaves them alive. See [who keeps
the night watch](architecture.md#who-keeps-the-night-watch) when two
shifts use the same equipment.

```ts
function press(watch: (s: ScopeSignal) => Promise<Either<'Expired', void>>) {
  return resource(async function* () {
    yield* spawn(watch)
    return yield* openLease()
  })
}
// press(watch) → Resource<'Expired', 'east', { readonly _tag: 'Jammed' }>
```

Use `yield* press(watch)` like any other description.
A direct owner can see `Expired` and `Jammed`. When the press competes
in [a search](#keep-the-first-working-connection), the winning monitor
can interrupt the parent with `Rejected` carrying `Expired`.
The [evening paper](../examples/nightmare-press.mts) exercises both
expiry and a jam during the losing release.

An ordinary `resource(function* () { … })` remains the small choice for
delegating descriptions. Use an async generator when you also need
`await`, `spawn` or `acquire`. Replace `resource.scoped(build)` with
`resource(build)`. The driver tracks each shared builder's dependencies
across awaits, so two concurrent openings can detect a cycle even when
both use the same signal.

### Share dependencies across parallel acquisitions

The east and west desks each need a printer. They must issue tickets from
the same roll. Make one shared description and pass it to both builders.

```ts
import { resource, scoped } from '@big-time/yeet'

const events: string[] = []
const roll = resource(
  () => {
    events.push('load')
    let next = 1
    return () => next++
  },
  () => {
    events.push('unload')
  },
).shared()

function desk(name: string) {
  return resource(function* () {
    const print = yield* roll
    return yield* resource(
      () => ({ print, name }),
      (desk) => {
        events.push('close ' + desk.name)
      },
    )
  })
}

const entrances = resource({ east: desk('east'), west: desk('west') })
const tickets = await scoped(async function* () {
  const { east, west } = yield* entrances
  return [east.print(), west.print()]
})
// tickets: Exit<never, readonly [number, number]>
```

- `resource({ east, west })` and `resource([east, west])` start independent
  acquisitions together. Keys and tuple positions survive out-of-order
  completion. Use a generator for dependencies that need an earlier value.
- `.shared()` makes the description itself the key. An in-flight open and
  its successful result are reused in the owning scope. Calling `.shared()`
  separately on the original twice creates two keys. Child scopes and retry
  attempts each get a fresh cache. Pass an acquired value to a child to use
  the parent's instance.
- The first failure cancels the scope. It waits for outstanding opens and
  releases even late successes, in reverse registration order. Each desk
  closes before the roll. Sibling order depends on completion order.
  Returned release failures retain their types.
- Cycles between shared descriptions delegated with `yield*` produce
  `Rejected` with a `TypeError`. Keep dependencies explicit in the builder.
  The runtime cannot detect waits hidden inside arbitrary async callbacks.

[Replay the duplicate tickets](nightmare-museum.md) and see what happens if the
paper jams after both sales.

### Keep the first working connection

Use `forkFirst` for a result you can take away from a child scope. A live
connection still needs its scope. With `resource.first`, the winning connection,
its dependencies and any background tasks stay together until release.

```ts
import {
  resource,
  scoped,
  type AllFailed,
  type ExitError,
} from '@big-time/yeet'

const live = new Set<string>()
function replica(site: string) {
  return resource(
    async () => {
      live.add(site)
      return { read: () => (live.has(site) ? site : 'closed'), site }
    },
    ({ site }) => {
      live.delete(site)
    },
  )
}

const database = resource.first([replica('east'), replica('west')]).shared()
const report = await scoped(async function* () {
  const db = yield* database
  return `${db.read()} (${live.size} open)`
})
// report: Exit<AllFailed<[ExitError, ExitError]>, `${string} (${number} open)`>
```

Both opens start together. Before the caller reads, Yeet cancels and joins
the losers, including late opens, and releases their resources. The report
says `east (1 open)` or `west (1 open)`. Once the scope finishes, `live` is
empty. Pass the factory signal to cancellable I/O. An open that ignores
cancellation can delay delivery.

- Each candidate gets a separate cache, even when two candidates depend
  on the same `.shared()` description. Sharing the search itself lets callers
  in one scope reuse a single selection.
- If every candidate fails, `AllFailed.errors` holds each failure in input
  order. An empty list gives `AllFailed` with an empty tuple. Each slot
  includes that candidate's own open and release errors.
- If a loser fails to release, the caller gets the cleanup failure and the
  scope releases the winner too. Typed release errors from any candidate
  remain visible to the caller.
- A background task spawned inside a factory can fail outside the factory's
  declared return type. Its failure travels as a `Rejected` cause. Before
  selection it rules out that candidate. After selection it interrupts the
  owning scope.

[Replay a lease expiry during cleanup](nightmare-press.md) to see how
selection, disposal and a retry interact.

## Run a group

### Require every result

When the work is naturally a batch, use `signal.forkAll`. It starts every task
with a child signal, returns values in input order, and cancels siblings on the
first `Left` or rejection.

```ts
const result = await scoped(async function* (signal) {
  const [user, settings] = yield* signal.forkAll([
    (signal) => fetchUser(id, signal),
    (signal) => fetchSettings(id, signal),
  ] as const)

  return { user, settings }
})

// inferred:
// Exit<FetchUserError | FetchSettingsError, { user: User; settings: Settings }>
```

### Name the results

Use a record when each child has a distinct role. Both `forkAll` and
`all` keep the keys and infer each value separately.

```ts
import { all, right, scoped } from '@big-time/yeet'

const overview = await scoped((signal) =>
  signal.forkAll({
    account: (child) => right(child.aborted ? 'closed' : 'Finance'),
    balance: async () => right(1200),
  }),
)
// Exit<never, { account: 'closed' | 'Finance'; balance: 1200 }>

const summary = all({ team: right('Finance'), paid: () => right(3) })
```

`forkAll` cancels unfinished siblings on the first failure and waits for
cleanup. Trace labels default to the key. An explicit `named` label takes
precedence. `all` waits for every input and picks the first failure in
key order. It stays synchronous for synchronous inputs.

### What if the receipt fails to flush?

Suppose a check returns `Busy` after a sibling writes a receipt. The
printer then returns `Flush` during release. Only `Busy` is retryable.

```ts
import { acquire, all, left, retry } from '@big-time/yeet'

let writes = 0
const receipt = await retry(
  async function* (s) {
    const job = s.fork(async function* () {
      yield* acquire(() => 'press', { release: () => left({ _tag: 'Flush' }) })
      return ++writes
    })
    return yield* all([left({ _tag: 'Busy' }), job.join()])
  },
  { attempts: 2, on: ['Busy'] },
)
// receipt: Exit<{ readonly _tag: 'Busy' }, [never, number], { readonly _tag: 'Flush' }>
// One write. Left(Suppressed(Busy, [Flush]))
```

With `all`, the first failure leads. Later
cleanup failures accompany it in input order, so the retry stops. A second
ordinary refusal adds nothing. Joining the same job twice contributes its
cleanup once.

[Compare three programs](../src/failure-provenance.test.ts) on the same
write. With `Promise.all`, both exits reach your code. Delegating the
check first can skip the receipt entirely. With `forkAll`, the group
owns both tasks and cancels unfinished siblings. With `all`, both inputs
run to settlement and their positions decide which failure leads.
Writes still need their own idempotency policy.

Both `all` and `forkAll` read own enumerable string and symbol keys in JavaScript enumeration
order. Use plain records. An empty record succeeds with `{}`. For separate
arrays of live failures and success values use `collect([...])`.

### Take the first success

Use `signal.forkFirst` when all candidates start together and the first
`Right` wins. A `Left` or rejection is recorded while viable siblings keep
running. Once a `Right` arrives, unfinished candidates are aborted with
`siblingSettled` and awaited. If everything fails, the result is a
tagged `AllFailed` error. Its `errors` tuple preserves input order.

A candidate's failed release survives even if it finishes before a sibling
wins. The join returns `CleanupFailed` with the incidents in reporting order.
If every candidate fails, each failure stays in its own `AllFailed` slot.
Any failed releases accompany that aggregate in `Suppressed`.

```ts
const result = await scoped(async function* (signal) {
  const answer = yield* signal.forkFirst([
    (signal) => askOpenAI(prompt, signal),
    (signal) => askAnthropic(prompt, signal),
    (signal) => askLocalModel(prompt, signal),
  ] as const)

  return answer
})

// inferred:
// Exit<
//     AllFailed<[
//       ExitError<OpenAIError>,
//       ExitError<AnthropicError>,
//       ExitError<LocalModelError>
//     ]>,
//     Completion
// >
```

That same shape covers replica reads without making the fastest outage defeat a
slightly slower healthy node:

```ts
const result = await scoped(async function* (signal) {
  const user = yield* signal.forkFirst([
    (signal) => readReplica('eu-west', id, signal),
    (signal) => readReplica('eu-north', id, signal),
    (signal) => readPrimary(id, signal),
  ] as const)

  return user
})
// inferred success: User
// all-failed result preserves each replica error by position
```

`signal.forkFirst([])` returns `Left({ _tag: 'AllFailed', errors: [] })`.

### Take the first answer

A fast cache miss wins a race against a slow hit. If you want the hit, use
`forkFirst` instead.

Use `signal.forkRace` when the first typed outcome wins. A winning `Right`
aborts the losers with `siblingSettled` (`{ _tag: 'SiblingSettled' }`) without
failing the enclosing scope; a winning `Left` aborts the losers with that
failure. Delegate the outcome to short-circuit the scope.

```ts
const result = await scoped(async function* (signal) {
  const profile = yield* signal.forkRace([
    (signal) => fetchFromEdgeCache(id, signal),
    (signal) => fetchFromOrigin(id, signal),
  ] as const)

  return profile
})

// inferred:
// Exit<EdgeError | OriginError, Profile>
```

## Bounded workers

Use `signal.forkEach` when the input may be large, the fan-out must be bounded,
and results should arrive as work finishes rather than in input order. The
source is lazy, only one source pull is in flight, and `active tasks + buffered
completions` never exceeds `concurrency`.

Pass a positive safe integer for `concurrency`. An invalid limit fails
the owning scope with `Left<Rejected>` before it opens the source or starts a worker.

```ts
const result = await scoped(async function* (signal) {
  for await (const { item, result } of signal.forkEach(
    documents,
    { concurrency: 8 },
    async function* (document, worker, index) {
      const session = yield* acquire(openSession, (s) => s.close())
      return yield* await session.embed(document, worker, index)
    },
  )) {
    const embedding = yield* result
    yield* await saveEmbedding(item.id, embedding)
  }

  return 'indexed' as const
})

// inferred:
// Exit<EmbedError | SaveError, 'indexed'>
```

Each worker closes its session before its completion reaches the loop.
The [print queue test](../src/fork-each-lease.test.ts) also tests the case where a resource
arrives after its worker has been cancelled.

Each completion is `{ item, index, result }`, so out-of-order work never loses
its identity. `result` is an `Exit`: `yield* result` for fail-fast behavior, or
inspect it and keep going when one bad item should not dismiss the whole class.

```ts
const result = await scoped(async function* (signal) {
  const failures: { replica: Replica; error: ExitError<ReplicaError> }[] = []

  for await (const { item: replica, result } of signal.forkEach(
    replicas,
    { concurrency: 4 },
    (replica, signal) => refreshReplica(replica, signal),
  )) {
    if (result._tag === 'Left') {
      failures.push({ replica, error: result.error })
      continue
    }
    publishFreshReplica(replica, result.value)
  }

  return failures
})

// inferred:
// Success value: { replica: Replica; error: ExitError<ReplicaError> }[]
```

Breaking the loop, calling `.return()`, or disposing the iterator with
`await using` closes the input and aborts unfinished children with
`forkEachStopped` (`{ _tag: 'ForkEachStopped' }`). Yeet waits for both source
and child teardown before settling. A pending source pull or worker that ignores cancellation can keep the scope open.

A source or worker can [request shutdown from inside a callback](testing.md#close-a-worker-pool-during-a-callback).
Request it with `void workers.return!()` and let the callback finish.
Awaiting that shutdown inside the same pending pull or worker would make
each wait for the other.

**Delivery transfers responsibility.** A completed worker can still be
waiting in the buffer. Until its completion reaches a reader, the iterator
accounts for failed cleanup on early exit. A discarded domain refusal stays
discarded. A failed release reaches the owner as a `Rejected` cause, since
the loop may never have delegated that worker's result. Once delivered,
the result is yours to inspect, recover from or propagate.

For example, one worker returns a receipt and two others fail to flush.
Breaking after the receipt must keep both failed flushes, even if they
finished before the break. The [schedule test](../src/ownership-laws.test.ts)
checks all six orders with tracing on and off. A surrounding retry runs
the write only once.

If an input pull fails while workers own resources, its `Rejected` error stays
primary even if the parent cancels during teardown. If cancellation happens
first, `Aborted` stays primary. Yeet attaches worker cleanup failures in input
order, followed by any pending pull failure and then any source-close failure.
Calling `.return()` again during teardown joins the same close operation.
The scope also closes partially consumed iterators before releasing its
resources, including when a manual `.next()` is still pending.

## Cancellation and cleanup

When the signal aborts, yeet returns `Left<Aborted>` and calls `gen.return()`,
so `finally`, `using`, and `await using` cleanup get their turn.

```ts
type Aborted = { readonly _tag: 'Aborted'; readonly reason: unknown }
```

`controller.abort()` supplies the platform's default `AbortError`.
`controller.abort(x)` can supply any reason. Narrow it before reading its fields.

Pass the parent signal to `scoped` and the child's signal to its I/O. A
pending await has to settle before the generator can unwind. Synchronous
work and an uncooperative read can keep the scope open indefinitely.
[Inspect pending work](diagnostics.md) to find the holdout.

Let the signal carry cancellation. Returning a custom `Left<Cancelled>`
just because `signal.aborted` adds an extra case to every caller's type.

An uncaught body exception or rejected await becomes `Left<Rejected>`.
If cancellation or a yielded failure already won, a failing lexical
disposer appears in `Suppressed.suppressed`. When several lexical disposers
fail together, the rejection cause keeps JavaScript's native
`SuppressedError` chain. A pending operation that rejects with the exact
abort reason adds no second failure. The same applies to a native
`AbortError` whose `cause` is that reason. An independent rejection during
shutdown stays visible under `Suppressed`, even when `attempt` or `capture`
has already converted it to a failure value.

For an operation that accepts a signal, pass it straight through. A race
against a separate cancellation promise can leave the I/O running.

```ts
import { attempt, scoped } from '@big-time/yeet'
import { setTimeout as sleep } from 'node:timers/promises'

function afterDelay(parent: AbortSignal) {
  return scoped(parent, async function* (signal) {
    return yield* attempt(() => sleep(1000, 42, { signal }))
  })
}
// afterDelay(parent) → DelegablePromise<Exit<never, number>>
```

If shutdown itself is the event you need, [check the signal before
listening](../examples/until-aborted.mts). The abort event only fires once.
A wait that can also finish normally needs to detach its listener. The
[ferry's stamp desk](../examples/nightmare-ferry.mts) uses `using` with
`addAbortListener` to do that as soon as the stamp arrives.

## Broadcast one source to named consumers

`signal.broadcast(source, consumers, { maxLag })` opens one async iterable and supplies each consumer with an ordered iterable of the same item references and a child scope signal.

```ts
const upload = await scoped(request.signal, async function* (signal) {
  const { format, digest, staged } = yield* signal.broadcast(
    (child) => readChunks(request.body, child),
    { format: inspectHeader, digest: sha256, staged: stageUpload },
    { maxLag: 2 },
  )
  // format: FileFormat, digest: string, staged: StagedUpload
  return yield* await publish(staged, { format, digest }, signal)
})
```

An ordinary consumer can return a value or an `Either`, synchronously or
asynchronously. It can return `right(iterator)` to pass an iterator as data.
An async generator consumer delegates outcomes with `yield*` just like a
fork. Its plain return value becomes the named result after cleanup.

Successful values retain their consumer names. Breaking out of a branch loop or returning from its consumer retires that branch. A consumer failure or source rejection cancels the group. Pass the supplied signal into blocking I/O so pending operations can finish during teardown.

Choose a positive safe integer for `maxLag`. It bounds the number of unread items per active consumer. A full branch pauses source pulls until it reads or retires. Each consumer can also be processing an item, and upstream buffering has its own limits. An empty consumer object succeeds without opening the source. [See the upload test](../src/broadcast-upload.test.ts).

## The reviewer gets a turn

The model is streaming a draft. The reviewer can stop it mid-sentence. Give
each feed a name and a factory that passes its child signal through to I/O.

```ts
// modelTokens(signal) yields string. reviewerCommands(signal) yields { stop: boolean }.
const draft = await scoped(async function* (signal) {
  let text = ''
  for await (const [source, item] of signal.select({
    token: modelTokens,
    review: reviewerCommands,
  })) {
    switch (source) {
      case 'token':
        text += item // string
        break
      case 'review':
        if (item.stop) return text // item: { stop: boolean }
        break
    }
  }
  return text
})
// draft: Exit<never, string>
```

The first pull opens the inputs. Each can have one pending read or one ready
item. Ready items take turns in arrival order. Once a review command is queued,
only the items already ahead of it can reach the consumer first. Each input
retires independently when exhausted. The loop ends when the last one retires.

Leaving the loop aborts the remaining readers, waits for each pending pull,
and calls each live iterator's `return()` if present. Pass the child signal
into any blocking read so that cleanup can finish. The scope also joins a
partially consumed selector before releasing its resources. A yielded `Left`
is an ordinary item until the consumer acts on it. A thrown factory or read
fails the scope with `Rejected`. Cleanup failures join the scope outcome in
source declaration order within the selection.

---

[Guide](README.md) · [Inspect a running scope](diagnostics.md)
