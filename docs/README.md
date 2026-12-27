[Home](../README.md) · [Recipes](recipes.md) · [API reference](reference.md) · [Nightmares](nightmares.md) · [Design](architecture.md)

# From a train ticket to a closed ledger

Ari took the train to a conference. Finance has the receipt, a spending
limit and a ledger that occasionally jams. By the end you’ll be able to
tell Ari whether the trip was approved **and** whether the ledger closed.

Run `npm install @big-time/yeet`. Paste the blocks in order into `travel.mts`.
Run `node travel.mts` or `bun travel.mts` after any chapter. Each chapter
adds one decision to the same program.

[1. Results](#1-results) · [2. Delegation](#2-delegation) · [3. Ownership](#3-ownership) · [4. Composition](#4-composition)

## 1. Results

**What can the caller get back?** The receipt drawer holds amounts in
cents. An empty slot means the receipt is missing. Returning zero would
make a missing ticket look suspiciously like a free ride.

```ts
import { left, right } from '@big-time/yeet'

const drawer = new Map([
  ['A17', 1200],
  ['B42', 90_000],
])

function lookup(id: string) {
  const cents = drawer.get(id)
  return cents === undefined ? left({ _tag: 'Missing', id }) : right(cents)
}

const ticket = lookup('A17')
// ticket: Left<{ readonly _tag: 'Missing'; readonly id: string }> | Right<number>

if (ticket._tag === 'Right') console.log(ticket.value)
else console.log('Please attach receipt', ticket.error.id)
```

Yeet calls those two possibilities `Either<E, A>`. Read `E` as the error
and `A` as the answer. TypeScript knows which field exists after you check
`_tag`. Change `'A17'` to `'C99'` in the call and the second branch runs.

The two tags answer different questions. `ticket._tag` tells you whether
the lookup succeeded. On a failure, `ticket.error._tag` tells you why.

## 2. Delegation

**What if the next line needs the answer?** Finance can approve up to
50,000 cents. It makes no sense to check the limit before finding the amount.

```ts
import { either } from '@big-time/yeet'

function approve(id: string) {
  return either(function* () {
    const cents = yield* lookup(id)
    if (cents > 50_000) return yield* left({ _tag: 'Review', id })
    return cents
  })
}
// approve(id) → Either<Missing | Review | Rejected, number>

console.log(approve('A17')) // Right with 1200
console.log(approve('B42')) // Left with Review
console.log(approve('C99')) // Left with Missing
```

`function*` lets the function pause. At `yield* lookup(id)`, a `Right`
resumes it with a number. A `Left` ends the flow there. Put a log after
that line and try all three IDs. Only `C99` misses the log. The amount
for `B42` makes it through the drawer and gets stopped at the spending limit.

The `return yield*` in the review branch sends the refusal out through
the same path as a missing ticket. `either` wraps the final number in `Right`. It also catches unexpected
throws as `Rejected`. The type comment uses `Missing` and `Review` as
short names for the tagged objects with an `id`. No union to maintain.

### Inspect here or pass it on?

The conference office offers an online copy. Its client returns a
promise and can reject. `attempt` catches a throw or rejection from the
client. We’ll use a local stand-in so you can run this on the train.

```ts
import { attempt } from '@big-time/yeet'

async function readCopy(id: string) {
  return lookup(id)
}

function fetchCopy(id: string) {
  return either(async function* () {
    const cents = yield* attempt(() => readCopy(id))
    return cents
  })
}

const copy = await fetchCopy('A17')
// copy: Either<Missing | Rejected, number>
console.log(copy)
```

Use `await fetchCopy(id)` to **inspect** the result. Inside an async flow,
use `yield* fetchCopy(id)` to **propagate** a failure and keep going with
the amount. Yeet’s pending results support both. An ordinary promise from
another library needs [one more step](composition.md#delegate-or-inspect).

## 3. Ownership

**When is the job finished?** Approval is cheap. Only open the ledger
once the claim has passed. Its last duty is to flush the page as it closes.

```ts
import { acquire, scoped } from '@big-time/yeet'

const entries: string[] = []

function post(id: string, jam = false) {
  return scoped(async function* () {
    const cents = yield* approve(id)
    const page = yield* acquire(() => entries, {
      release: () => (jam ? left('Jam') : right(undefined)),
    })
    page.push(id)
    return cents
  })
}

const posted = await post('A17', true)
// posted: Exit<Missing | Review, number, 'Jam'>
console.log(entries)
if (posted._tag === 'Left' && posted.error._tag === 'CleanupFailed') {
  console.log(posted.error.failures[0].cause)
}
```

The ledger contains `A17`. The result is a `Left`. Both are true.

The scope waits for release before reporting the result. Here the body
succeeded and release failed. Yeet calls that `CleanupFailed`. The second
log shows what went wrong when the page closed, `'Jam'`. Retrying the
write blindly could reimburse Ari twice.

`Exit<E, A, Release>` is an `Either` with the scope’s extra failure cases.
The third slot tells you what release can report. Leave it out when
there’s no typed release error. If the body and release both fail,
[`Suppressed` keeps both stories](concurrency.md#return-a-failure-from-release).

Try `post('B42', true)`. Approval refuses the claim before acquisition,
so there’s nothing to close and no jam to report.

## 4. Composition

**Which decisions can we make independently?** Ari’s colleague Bo has
lost receipt `C99`. Finance has already approved a signed duplicate for
750 cents. It would be rather bold to substitute that amount for every
missing receipt in the drawer.

```ts
import { all, recover } from '@big-time/yeet'

function approvedAmount(id: string) {
  return recover(approve(id), {
    Missing: (missing) => (missing.id === 'C99' ? right(750) : left(missing)),
  })
}

const pair = all({
  ari: approvedAmount('A17'),
  bo: approvedAmount('C99'),
})
// pair: Either<Missing | Review | Rejected, { ari: number; bo: number }>
console.log(pair)
```

`recover` calls the handler only for `Missing`. For `C99` it supplies the
approved amount. For every other missing ID it hands back the error.
Both calls run before `all` sees their results. The keys survive in the
answer, `{ ari: 1200, bo: 750 }`. Try `'B42'` for Bo. The `Missing` handler
has no say over `Review`.

For an audit, the office needs the original amounts on `A17` and `B42`.
The lookups can run at the same time. Give `forkAll` two functions to
start. The scope passes its signal as `s`. Since the group is the whole
job, we can return its handle directly.

```ts
const copies = await scoped((s) =>
  s.forkAll({
    ari: () => fetchCopy('A17'),
    bo: () => fetchCopy('B42'),
  }),
)
// copies: Exit<Missing, { ari: number; bo: number }>
console.log(copies)
```

The drawer actually contains `B42`. **Finding a receipt and approving
payment are different jobs.** Here both lookups succeed. The parent
waits for its children before you see the result.

Use [`all`](composition.md#independent-inputs-with-all-and-collect) for
results you already have. Use [`forkAll`](concurrency.md#require-every-result)
when you want a scope to start and supervise the work. For a dependent
step like approving the amount you just found, plain `yield*` is enough.

## Where next?

- **Try a real input.** [Validate a claim with an existing schema](../README.md#reimburse-a-claim).
- **Something went wrong halfway through.** [Follow a rejected row through an import](recipes.md#follow-one-failure-through-an-import).
- **I have a particular job in mind.** [Browse recipes](recipes.md) or [look up a signature](reference.md).
- **I want to break it.** [Issue two museum tickets with the same number](nightmare-museum.md).
- **I’m curious how it works.** [Follow the lifetime of a job](architecture.md#follow-the-lifetime).
