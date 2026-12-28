[Guide](README.md) · [Recipes](recipes.md) · [API reference](reference.md)

# Composition helpers

In the [posting job](../README.md#four-workers-one-ledger), one failed claim
stops the batch. At the expense form, that would mean asking an employee to
fix the amount, resubmit, then discover the missing receipt. Pick the helper
according to what the caller can do with the outcome.

## Choose how the work runs

For dependent steps, [`either`](../README.md#quick-start) stops at the first
failure. Decide what to do **before** delegating a result with `yield*`.

- [`capture`](#capture-instead-of-short-circuit) keeps a result local so you can inspect it.
- [`recover`](#recover-selected-tags) gives selected domain failures a second path.
- [`attempt`](#map-a-rejection-with-attempt) can give a thrown or rejected operation a domain error.
- [`ensure`](#narrow-a-value-with-a-guard) checks a condition or narrows a value you already have.

For several checks or independent jobs, choose what should run after a failure.

| Helper                                                        | What starts                                            | What the caller gets                                 |
| ------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------- |
| [`parse(schema, input)`](#parse-with-an-existing-schema)      | The schema checks unknown input                        | Its transformed output or the original issues        |
| [`validate(generator)`](#accumulate-errors-with-validate)     | Checks run in sequence                                 | The final return value or all errors                 |
| [`firstOf`](#ordered-fallback-with-firstof)                   | One synchronous alternative at a time                  | First success or all failures                        |
| [`collect(iterable)`](#partition-a-batch-with-collect)        | Pull synchronous outcomes until exhaustion or a defect | Separate lists of values and live failures           |
| [`all`](#independent-inputs-with-all-and-collect)             | All inputs, including thunks                           | Tuple or record, or the first failure in input order |
| [`collect(inputs)`](#independent-inputs-with-all-and-collect) | All inputs, including thunks                           | Separate lists after all inputs settle               |
| `signal.forkAll`                                              | Concurrent child tasks                                 | Tuple or record, or the first observed failure       |
| `signal.forkFirst`                                            | Concurrent child tasks                                 | First success or all failures in input order         |
| `signal.forkRace`                                             | Concurrent child tasks                                 | First outcome                                        |

[Fork groups](concurrency.md#run-a-group) cancel and join unfinished siblings before returning.
A cleanup failure can change the outcome. Use `signal.forkEach` to
limit concurrency and consume one completion at a time.

If the answer is a live connection, the caller needs it to stay open.
[Choose by lifetime](recipes.md#choose-a-lifetime) before deciding which
operations to run in parallel.

## Delegate or inspect

Inside an async generator, use `yield*` to propagate failure. Use `await`
when you need the outcome itself. Both consumers can share one operation.

```ts
import { all, either, right } from '@big-time/yeet'

const account = either(async function* () {
  const { team, paid } = yield* all({
    team: Promise.resolve(right('Finance')),
    paid: right(3),
  })
  return { team, paid }
})

const observed = await account
// observed: Either<Rejected, { team: 'Finance'; paid: 3 }>
const label = await either(async function* () {
  const { team, paid } = yield* account
  return `${team} paid ${paid} claims`
})
```

A `DelegablePromise<T>` carries an asynchronous `Either` or `Exit`. It is a native `Promise<T>` with a shared async iterator
method. `Promise.resolve(account)` retains identity, and each delegation
gets its own cursor. Reusing the operation never restarts it.

This works for async `either`, `capture`, `recover`, `all`, `parse`, `scoped`, `deadline`,
`retry`, `handle.join()`, stream drains
(`bytes`, `text`, `json`, `consume`, `collectText`), `schedule` and
`checkSchedules`. Keep using `await` for `collect` partitions and
`for await` for streams of items.

The handles returned by [forks](concurrency.md#scoped-forks), fork groups and
`broadcast` support `yield* job`. Call `job.join()` to claim the exit as a
native `DelegablePromise`. Awaiting the handle itself leaves it unread.

A delegated operation returns its success value when iteration finishes.
A stream emits each item before finishing. Passing an operation to a stream
reader would silently lose the success value. Yeet's stream helpers,
`select`, `broadcast` and `forkEach` reject that mix-up at compile time.
Keep the inferred type. Widening a step to `AsyncIterable` erases the distinction.

An `async` wrapper or `.then()` creates an ordinary promise. For an
ordinary `Promise<Either<E, A>>`, use `yield* await`. Return the Yeet
operation directly from a plain function to preserve delegation. The
[benchmark](benchmarks.md#delegating-parse) measures the cost of each form.

### When a success contains a promise

Async delegation waits for the success payload. Inspection preserves the
original outcome. Synchronous delegation gives you the payload as stored.

```ts
import { attempt, either, right } from '@big-time/yeet'

const pending = Promise.resolve(42)
const answer = right(pending)
const original = answer.value // the original Promise<number>
const result = await either(async function* () {
  const a = yield* answer
  const b = yield* attempt(() => answer)
  return a + b
})
// result: Either<Rejected, number>
// Right(84)
```

`yield* attempt(() => right(pending))` waits for the resolved value.
A rejection goes to the attempt's mapper, or becomes `Rejected` by default.
A returned `Left` still bypasses the mapper. To pass a promise as data,
return `right({ pending })` and take responsibility for observing it.
Only the top-level payload is awaited. A promise that resolves to another
live outcome delivers that outcome as data.

## Recover selected tags

A missing receipt can come from the cache. A denied request has to go
back to the caller. Apply `recover` to the outcome or promise before using
`yield*`, since delegating the original `Left` would end the generator.

```ts
import { recover, left, right, type Either } from '@big-time/yeet'

type Missing = { _tag: 'Missing'; id: number }
type Denied = { _tag: 'Denied'; reason: string }

function receipt(
  input: Either<Missing | Denied, string>,
  cache: Map<number, string>,
) {
  return recover(input, {
    Missing: ({ id }) => {
      const copy = cache.get(id)
      return copy === undefined ? left({ _tag: 'CacheMiss', id }) : right(copy)
    },
  })
}
// Either<Rejected | Denied | { readonly _tag: 'CacheMiss'; readonly id: number }, string>
```

Each key narrows its handler's argument. The selected handler runs once.
Its failures replace the handled tag and its successes join the result type.

If TypeScript cannot infer recovery tags, check the inputs to each
`yield*`. One `unknown` error absorbs the entire failure union. An
[extracted worker](streams.md#structured-streams) can pass the source
error through as a generic `E`. For a widened `_tag: string`, keep the
literal tag by constructing the refusal with `left({ _tag: 'Missing' })`.

A replica can answer a missing lookup asynchronously. Delegate the
recovered operation directly, even when the lookup returns a plain promise.

```ts
import { either, recover, type Either } from '@big-time/yeet'

type Missing = { _tag: 'Missing'; id: number }
type Offline = { _tag: 'Offline' }

function lookup(
  primary: Promise<Either<Missing, string>>,
  replica: (id: number) => Promise<Either<Offline, string>>,
) {
  return either(async function* () {
    return yield* recover(primary, { Missing: ({ id }) => replica(id) })
  })
}
// DelegablePromise<Either<Offline | Rejected, string>>
```

A pending input always gives a `DelegablePromise`. With a settled input
only a selected handler that returns a promise makes recovery asynchronous.
A thrown handler or a rejected promise becomes `Left<Rejected>`. Pass the
same signal to both reads when the caller owns their cancellation.

A success, an unmatched failure, or a `Rejected`, `Aborted`, `CleanupFailed` or `Suppressed`
passes through unchanged. If a transaction failed to close after reporting
`Missing`, the caller still needs to see both failures. The cache stays shut.

## Match every outcome

`recover` lets the computation continue. At the boundary, `match` returns
the selected handler's value directly. Here a missing receipt has already been handled,
so the remaining handlers cover a success and an unexpected defect.

```ts
import {
  match,
  recover,
  right,
  type Either,
  type Rejected as Defect,
} from '@big-time/yeet'

function status(result: Either<{ _tag: 'Missing' } | Defect, number>) {
  const count = recover(result, { Missing: () => right(0) })
  return match(count, {
    Right: (n) => n,
    Rejected: () => 'unavailable' as const,
  })
}
// status(result) → number | 'unavailable'
```

The error union needs a finite set of literal string tags. `Right` is
reserved for the success handler. Include infrastructure tags such as
`Aborted`, `CleanupFailed` and `Suppressed` when the result can carry them. For arbitrary
errors, narrow the outcome yourself. Like a switch, `match` lets defects
in handler code propagate. Use `capture` for a fallible boundary.

### Share the failures every route knows

The menu and order routes agree about a cancelled request. Only the order
route can run out of pie. Check the shared handlers once, then spread them
into each call to `match`.

```ts
import * as yeet from '@big-time/yeet'

const httpFailures = {
  Aborted: () => 499,
  Rejected: () => 500,
  CleanupFailed: () => 500,
  Suppressed: () => 500,
} satisfies yeet.FailureHandlers

function orderStatus(order: yeet.Exit<{ _tag: 'SoldOut' }, number>) {
  return yeet.match(order, {
    ...httpFailures,
    Right: () => 201,
    SoldOut: () => 409,
  })
}
// orderStatus(…) → number
```

`satisfies` checks the keys and preserves the inferred return types. Supply
your own tagged union with `FailureHandlers<E>` for a group of domain errors.
A route can override a handler after the spread. For a smaller union, pick
just the keys it needs, such as `Rejected: httpFailures.Rejected`.
Missing and extra cases still fail at the call to `match`.

## Parse with an existing schema

Use the Standard Schema your application already has. The schema owns
the rules, transformations and issue paths. Import `parse` from
`@big-time/yeet/schema`. Here the ferry receives a fare as text and
the refund desk needs a number.

```ts
import { parse } from '@big-time/yeet/schema'
import { z } from 'zod'

const ticketSchema = z.object({
  id: z.string(),
  cents: z.string().transform(Number).pipe(z.int().positive()),
})

const ticket = await parse(ticketSchema, { id: '17', cents: '1201' })
// Either<InvalidInput | Rejected, { id: string; cents: number }>
// Right({ id: '17', cents: 1201 })
```

The example uses Zod. Any Standard Schema v1 validator works, and Yeet
has no runtime dependency on a schema library. `parse` accepts `unknown`
and always returns a promise. It inspects a plain validation result
immediately and awaits asynchronous results before inspecting them.

- A success contains the schema's output, including any transformations.
- An `InvalidInput` carries the original `issues` array. Use `recover` to
  handle that tag or inspect the paths to send a row to quarantine.
- A throw or rejection from the validator becomes `Rejected`. Errors
  thrown while evaluating the arguments happen before `parse` runs.

Inside an async generator, delegate when a bad row should stop the job.
The native promise from `parse` also supports `yield*`. Each delegation
gets a fresh iterator over the same validation. `yield* await parse(...)`
still works. A chained `.then(...)` or an `async` wrapper returns an
ordinary promise, so use `yield* await` there.

```ts
import { either } from '@big-time/yeet'

function fare(input: unknown) {
  return either(async function* () {
    const ticket = yield* parse(ticketSchema, input)
    return ticket.cents
  })
}
// fare(input) → DelegablePromise<Either<InvalidInput | Rejected, number>>
```

A schema can itself produce an outcome. Parsing a valid error envelope
with `eitherSchema` gives `Right(Left(error))`. The outer result says
whether the message was readable. The inner one says whether the operation
succeeded. [The ferry's claims desk](nightmare-ferry.md) uses this distinction.

## Accumulate errors with `validate`

Use [Standard Schema](#parse-with-an-existing-schema) for unknown input.
Here the expense is already typed. The clerk wants one decision and every
reason it could not be approved. A missing account makes the budget check
impossible. The clerk can still ask for the missing signature.

```ts
import { left, validate, type Either, type ChecksFailed } from '@big-time/yeet'

function authorizePayment(
  account: Either<'MissingAccount', { available: number }>,
  signed: boolean,
  cents: number,
) {
  return validate(function* (check) {
    const budget = yield* check(account)
    if (budget && cents > budget.available) yield* check(left('OverBudget'))
    if (!signed) yield* check(left('Unsigned'))
    return cents
  })
}

const payment = authorizePayment(left('MissingAccount'), false, 700)
// Either<ChecksFailed<'MissingAccount' | 'OverBudget' | 'Unsigned' | Rejected>, number>
// Left({ _tag: 'ChecksFailed', errors: ['MissingAccount', 'Unsigned'] })
```

`yield* check(account)` gives the generator the budget on success.
On failure it records the error and resumes with `undefined`. A successful
`undefined` also resumes with `undefined`, so inspect the original outcome
if the distinction matters. Only a run with no errors returns the amount.

A failed release occupies a check slot. The outer `Suppressed` report
keeps it visible to callers that only inspect the first failure.

```ts
import { acquire, all, left, scoped, validate } from '@big-time/yeet'

const receipt = await scoped(async function* () {
  yield* acquire(() => 'press', { release: () => left('Jam') })
  return 42
})
// receipt: Exit<never, 42, 'Jam'>
const review = validate(function* (check) {
  yield* check(receipt)
  yield* check(left('Unsigned'))
})
// Left(Suppressed(ChecksFailed([CleanupFailed(['Jam']), 'Unsigned']), ['Jam']))

const decision = all([left('Busy'), review])
// Left(Suppressed('Busy', ['Jam']))
```

With a plain `left('Jam')`, the batch returns `Left('Busy')`. A failed
release makes the receipt unsafe to repeat, so `retry` stops.

Use `validate` when one check decides which others make sense and you
need a single result. To keep every successful item alongside failures,
use [`collect`](#partition-a-batch-with-collect). To stop on the first failure,
use [`either`](#delegate-or-inspect).

## Narrow a value with a guard

If a check should also narrow the value, pass the value and predicate to
`ensure`. The receipt desk already has a typed union. It only needs to know
whether the clerk has signed this particular receipt.

```ts
import { either, ensure } from '@big-time/yeet'

type Receipt = { status: 'draft' } | { status: 'signed'; clerk: string }

function filedBy(receipt: Receipt) {
  return either(function* () {
    const signed = yield* ensure(
      receipt,
      (row) => row.status === 'signed',
      (row) => ({ _tag: 'Unsigned', status: row.status }),
    )
    // signed: { status: 'signed'; clerk: string }
    return signed.clerk
  })
}
```

A type predicate narrows the returned value. A boolean predicate keeps its
original type. Both receive the original object, and the error factory only
runs on a failed check. Either callback can throw a defect, which becomes
`Rejected`. Use `ensure(condition, onFail)` when you only need to proceed or stop.

For a nullable lookup, `ensure(value, x => x != null, onMissing)` infers
`NonNullable<T>` and preserves zero, false and empty strings.

## Map a rejection with `attempt`

Use `yield* attempt(work)` in an async `either` or `scoped` generator.
For a thunk, each delegation calls `work` once. The result is awaited, and a synchronous
throw or rejection stops the flow with `Rejected`. A second argument lets
the caller name the failure.

```ts
import { attempt, either } from '@big-time/yeet'

function lookup(id: string, fetchUser: (id: string) => Promise<User>) {
  return either(async function* () {
    return yield* attempt(
      () => fetchUser(id),
      (cause) => ({ _tag: 'UserUnavailable', id, cause }),
    )
  })
}
// DelegablePromise<Either<{ readonly _tag: 'UserUnavailable'; readonly id: string;
//                  readonly cause: unknown } | Rejected, User>>
```

If the request has already started, pass the promise directly. Creating
`const lookup = attempt(pending, classify)` observes rejection immediately,
even if the flow stops before reaching `yield* lookup`. Delegating twice
shares one request and one mapping. Use a thunk inside `retry` to start a
fresh operation each time. A throw while evaluating `attempt(read())`
happens before `attempt` receives the argument.

The mapper receives the original cause as `unknown`. If the mapper itself throws,
its defect becomes `Rejected`. In a scope, pass `signal` to the underlying operation
inside the thunk for cooperative cancellation.

If the work returns an `Either`, a single delegation handles both failure
channels. The mapper sees only throws and rejections. An existing `Left`
propagates unchanged and a `Right` supplies its value.

```ts
const refund = await either(async function* () {
  return yield* attempt(() => bank.credit(ticket), classifyCableFault)
})
// refund: Either<DisputedFare | ReceiptLost | Rejected, Ticket>
```

In [the ferry](nightmare-ferry.md), a broken cable becomes `ReceiptLost`
and can be retried. A returned `DisputedFare` skips the mapper. To keep
either outcome as data, use `capture` or wrap it explicitly in `right`.

## Capture instead of short-circuit

A lookup might fail locally while the claim can still be approved. Suppose
`readCache(id)` returns `Either<'Miss' | 'Corrupt', Policy>` and
`readLedger(id)` returns `Either<'Offline', Policy>`.

```ts
import { capture, either, left } from '@big-time/yeet'

function findPolicy(id: string) {
  return either(function* () {
    const cached = capture(readCache(id))
    if (cached._tag === 'Right') return cached.value
    if (cached.error === 'Corrupt') return yield* left(cached.error)
    return yield* readLedger(id)
  })
}
// Either<'Corrupt' | 'Offline' | Rejected, Policy>
```

Only a cache miss reaches the ledger. The guard narrows `cached.error`
to `'Corrupt'`. Delegating the original `cached` would keep `'Miss'` in
the inferred failure union. Build the refusal from the narrowed value.

An existing `Either` passes through
`capture` by identity. If the lookup itself can throw or reject, use
`await capture(() => readCache(id))` in an async flow. The captured
error union then also includes `Rejected`.

Use `capture(() => read(), classify)` to start the operation once now.
The mapper sees a thrown start or rejection and leaves a returned `Left`
alone. Use `yield* attempt(() => read(), classify)` to start fresh on
each delegation. Both protect against a throwing mapper. Use `right(value)`
for plain data, including functions you want to keep as values.

Even a function declared to return a promise can throw before returning it.
Use `await` or `yield*` on the captured result. This also applies to batches
of thunks. A synchronous startup failure may leave no promise to chain.

## Independent inputs with `all` and `collect`

Suppose the receipt store and the policy service each return a promised
`Either`. A reviewer needs both values in their original positions.

```ts
import { all } from '@big-time/yeet'

type Failure = ReceiptError | PolicyError | Rejected
const packet = await all([() => fetchReceipt(id), () => fetchPolicy(id)])
// Either<Failure, [Receipt, Policy]>
```

Passing thunks lets `all` capture an exception thrown while starting a
request. Async inputs settle concurrently. If several fail, the first failure
by input position leads. Later releases keep their typed causes in
[`Suppressed`](concurrency.md#what-if-the-receipt-fails-to-flush).

```ts
import { all, left, type CleanupFailed, type Either } from '@big-time/yeet'

const check = left('Busy')
const refusal = left('Flush')
const plain = all([check, refusal])
// Either<'Busy' | 'Flush' | Rejected, [never, never]>

function forward(result: Either<'Flush' | CleanupFailed<'Flush'>, number>) {
  return all([check, result])
}
```

A refusal carries `'Flush'`. A failed release carries `CleanupFailed`
with `'Flush'` in `failures[0].cause`. Returning `left(result.error)` or
decoding the report preserves the distinction.

For signal-aware siblings that should cancel one
another, use [`signal.forkAll`](concurrency.md#scoped-forks).

The auditor doing a month-end inventory wants both lists instead:

```ts
import { collect } from '@big-time/yeet'

const { values, failures } = await collect(
  ids.map((id) => () => fetchReceipt(id)),
)
// values: Receipt[]
const errors = failures.map((failure) => failure.error)
// errors: (ReceiptError | Rejected)[]
```

## Ordered fallback with `firstOf`

`firstOf` pulls synchronous outcomes until one succeeds. Reading the
archive costs money, so start with the cache.

```ts
import {
  firstOf,
  type AllFailed,
  type CleanupFailed,
  type Suppressed,
} from '@big-time/yeet'

type Misses = AllFailed<
  ('Miss' | 'Corrupt' | 'Offline' | Rejected | CleanupFailed<Rejected>)[]
>
const stores = [readCache, readLocalArchive]
const policy = firstOf(stores.values().map((read) => read(id)))
// policy: Either<Misses | Suppressed<Misses, Rejected>, Policy>
```

The `.values()` matters. An iterator's `.map()` calls each lookup on demand.
A cache hit closes the iterator before the archive runs. Array `.map()`
would call both before the search starts. If you have the results already,
pass the array directly.

On exhaustion, `AllFailed.errors` holds the failures in lookup order. An
empty source gives an empty list. A `Right(undefined)` is a win.

A fallback can replace a missing value. It cannot undo a failed release.
Here the writer produces a receipt, then closing the press fails with `Jam`.

```ts
import { acquire, all, firstOf, left, right, scoped } from '@big-time/yeet'

const receipt = await scoped(async function* () {
  yield* acquire(() => 'press', { release: () => left('Jam') })
  return 42
})
// receipt: Exit<never, 42, 'Jam'>
const cached = right(7)
const miss = firstOf([left('Jam'), cached]) // Right(7)
const jam = firstOf([receipt, cached]) // Left(CleanupFailed(['Jam']))

const exhausted = firstOf([receipt]) // Left(Suppressed(AllFailed([CleanupFailed(['Jam'])]), ['Jam']))
const batch = all([left('Busy'), exhausted])
// Left(Suppressed('Busy', ['Jam']))
```

Only candidates pulled through the first success count. The search closes
the iterator at that point. Earlier failed releases override a win with
`CleanupFailed`. On exhaustion they accompany `AllFailed` in `Suppressed`.

### What if closing the iterator fails?

A cache hit stops the search. If the cache throws while closing, the hit
cannot be delivered. The search reports the defect in `AllFailed.errors`
and keeps it as cleanup when another failure takes precedence.

```ts
import { all, firstOf, left, right } from '@big-time/yeet'

const receipt = firstOf(function* () {
  using press = {
    [Symbol.dispose]() {
      throw 'Jam'
    },
  }
  yield right(7)
})
// Success type: 7
// Left(Suppressed(AllFailed([CleanupFailed([Rejected('Jam')])]), [Rejected('Jam')]))

const batch = all([left('Busy'), receipt])
// Left(Suppressed('Busy', [Rejected('Jam')]))
```

A throw during `next()` is a producer defect. The same throw during
`return()` is a cleanup incident and prevents retry. Arrays use indexed
access. For iterators, the inferred failure union includes a possible
`Suppressed` report even when every candidate is ordinary.

[`signal.forkFirst`](concurrency.md) starts competing lookups concurrently.

## Partition a batch with `collect`

```ts
import { collect } from '@big-time/yeet'

const { values, failures } = collect(claims.values().map(approve))
// values: number[]
const errors = failures.map((failure) => failure.error)
// errors: (ReviewRequired | Rejected | CleanupFailed<Rejected>)[]
```

Read `failure.error` for a report or delegate `yield* failure` to propagate it.
Rebuilding it with `left(failure.error)` keeps the same cleanup policy.

```ts
import { acquire, all, collect, left, right, scoped } from '@big-time/yeet'

const receipt = await scoped(async function* () {
  yield* acquire(() => 'press', { release: () => left('Jam') })
  return 42
})
// receipt: Exit<never, 42, 'Jam'>
const parts = collect([right(7), left('Jam'), receipt])
// parts.values is [7]. The failures contain 'Jam' and CleanupFailed(['Jam']).
const decision = all([left('Busy'), ...parts.failures])
// Left(Suppressed('Busy', ['Jam']))
```

The first `Jam` is a fresh refusal. The second came from closing the press.
Passing both failures to `all` lets it preserve the failed release. Inside
a generator, `yield* failure` forwards a single failure directly.

Both consumers accept an array, a set, a generator instance or another
synchronous iterable of outcomes. Pass a factory such as `function* () { … }`
to open the sequence inside the error boundary. In a generator, `yield`
publishes an item. A generator's final return is discarded. TypeScript
rejects a lone outcome as an item source.

`collect` pulls once, preserving order within each list. Use
[an array of promises or thunks](#independent-inputs-with-all-and-collect)
for concurrent work. The array overload observes every started job.

Here `approve` is the [README policy](../README.md#add-a-business-rule). Every claim
gets a decision, including the ones after a claim that needs review.

---

[Guide](README.md) · [Own work and resources](concurrency.md)
