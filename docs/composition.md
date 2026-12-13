[← README](../README.md) · [Documentation](README.md)

# Composition helpers

In the [posting job](../README.md#four-workers-one-ledger), one failed claim
stops the batch. At the expense form, that would mean asking an employee to
fix the amount, resubmit, then discover the missing receipt. Pick the helper
according to what the caller can do with the outcome.

## Recover selected tags

A missing receipt can come from the cache. A denied request has to go
back to the caller. Apply `recover` to the settled outcome before using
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

Each key narrows its handler's argument. The handler returns an `Either`
synchronously and runs at most once. Its new failures and success values
join the result type. A handler that throws produces `Left<Rejected>`. Both the root and
`@big-time/yeet/flow` export `recover`.

A success, an unmatched failure, or a `Rejected`, `Aborted` or `Suppressed`
passes through unchanged. If a transaction failed to close after reporting
`Missing`, the caller still needs to see both failures. The cache stays shut.

## Accumulate errors with `validate`

```ts
import { ensure, validate } from '@big-time/yeet'

function checkForm(cents: number, receipt: string) {
  return validate(function* (check) {
    yield* check(
      ensure(
        Number.isSafeInteger(cents) && cents > 0,
        () => 'InvalidAmount' as const,
      ),
    )
    yield* check(
      ensure(receipt.trim().length > 0, () => 'MissingReceipt' as const),
    )
    return { cents, receipt }
  })
}

const form = checkForm(0, '')
// Either<('InvalidAmount' | 'MissingReceipt' | Rejected)[], { cents: number; receipt: string }>
// Left(['InvalidAmount', 'MissingReceipt'])
```

A failed `check` contributes an error and gives the generator `undefined` for
that step. Later checks still run. If any failed, the caller gets their errors
in encounter order.

## Map a rejection with `attempt`

Use `yield* attempt(work)` in an async `either` or `scoped` generator.
Each delegation calls `work` once. The result is awaited, and a synchronous
throw or rejection stops the flow with `Rejected`. A second argument lets
the caller name the failure.

```ts
import { attempt, either } from '@big-time/yeet/flow'

function lookup(id: string, fetchUser: (id: string) => Promise<User>) {
  return either(async function* () {
    return yield* attempt(
      () => fetchUser(id),
      (cause) => ({ _tag: 'UserUnavailable', id, cause }),
    )
  })
}
// Promise<Either<{ readonly _tag: 'UserUnavailable'; readonly id: string;
//                  readonly cause: unknown } | Rejected, User>>
```

The mapper receives the original cause as `unknown`. If the mapper itself throws,
its defect becomes `Rejected`. In a scope, pass `signal` to the underlying operation
inside the thunk for cooperative cancellation.

A successful return passes through unchanged, including an `Either` value.
For work that already returns `Promise<Either<E, A>>`, use `yield* await work()`
to propagate its domain error. Use `raise.capture` to inspect the outcome
locally and handle rejections too.

## Capture instead of short-circuit

A lookup might fail locally while the claim can still be approved. Suppose
`readCache(id)` returns `Either<'Miss' | 'Corrupt', Policy>` and
`readLedger(id)` returns `Either<'Offline', Policy>`.

```ts
import { either } from '@big-time/yeet/flow'

function findPolicy(id: string) {
  return either(function* (raise) {
    const cached = raise.capture(readCache(id))
    if (cached._tag === 'Right') return cached.value
    if (cached.error === 'Corrupt') return raise(cached.error)
    return yield* readLedger(id)
  })
}
// Either<'Corrupt' | 'Offline' | Rejected, Policy>
```

Only a cache miss reaches the ledger. An existing `Either` passes through
`raise.capture` by identity. If the lookup itself can throw or reject, use
`await raise.capture(() => readCache(id))` in an async flow. The captured
error union then also includes `Rejected`.

## Independent inputs with `all` and `collectAll`

Suppose the receipt store and the policy service each return a promised
`Either`. A reviewer needs both values in their original positions.

```ts
import { all } from '@big-time/yeet'

const packet = await all([() => fetchReceipt(id), () => fetchPolicy(id)])
// Either<ReceiptError | PolicyError | Rejected, [Receipt, Policy]>
```

Passing thunks lets `all` capture an exception thrown while starting a
request. Async inputs settle concurrently. If several fail, the first failure
by input position wins. For signal-aware siblings that should cancel one
another, use [`signal.forkAll`](concurrency.md#scoped-forks).

The auditor doing a month-end inventory wants both lists instead:

```ts
import { collectAll } from '@big-time/yeet'

const { values, errors } = await collectAll(
  ids.map((id) => () => fetchReceipt(id)),
)
// values: Receipt[]
// errors: (ReceiptError | Rejected)[]
```

## Ordered fallback with `firstOf`

`firstOf` tries yielded results in order and returns on the first success.
That makes it useful when asking the archive costs money.

```ts
import { firstOf } from '@big-time/yeet'

const policy = firstOf(function* () {
  yield readCache(id)
  yield readLocalArchive(id)
})
```

A cache hit ends the generator before the archive lookup starts. If both
return a `Left`, the result carries both errors in lookup order.
[`signal.forkFirst`](concurrency.md) starts competing lookups concurrently.

## Partition a batch with `collect`

```ts
import { collect } from '@big-time/yeet'

const { values, errors } = collect(function* () {
  for (const claim of claims) yield approve(claim)
})
// values: number[]
// errors: the policy errors from approve, in encounter order
```

Here `approve` is the [README policy](../README.md#quick-start). Every claim
gets a decision, including the ones after the live demo.
