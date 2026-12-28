[Guide](README.md) · [API design](surface.md) · [Nightmares](nightmares.md)

# What runs a Yeet program?

**Who is still using the press when the editor gets an answer?**
The answer determines when the press may close, which failures can
reach the editor and whether a retry is safe.

Yeet is a library for structured control flow in TypeScript. JavaScript
runs the program. A [generator driver](../src/generator.ts) resumes a
successful step or unwinds a failure. A [scope](../src/scope.ts) joins
children and readers before releasing the handles they borrow. Pass
dependencies as ordinary arguments or capture them in a closure.

## Follow the lifetime

Read the line that starts the work, then find the owner that waits for it.

| Expression                              | When work starts       | Who waits for it                                                    |
| --------------------------------------- | ---------------------- | ------------------------------------------------------------------- |
| `const job = either(async function* …)` | At the call            | Callers can await or delegate the same outcome promise.             |
| `const step = acquire(open, close)`     | At `yield* step`, once | The delegating scope joins opening and owns cleanup.                |
| `const press = resource(open, close)`   | At each `yield* press` | The delegating scope. Use `.shared()` for one opening per owner.    |
| `const step = spawn(watch)`             | At `yield* step`, once | The delegating scope. A child failure interrupts it.                |
| `const job = editor.fork(print)`        | At the call            | The editor joins the child. Its caller can handle the exit locally. |
| `await using file = open()`             | At the call to `open`  | The lexical block waits for disposal when it exits.                 |

A fork separates **joining work** from **reading its result**.
The editor always joins the printer. Reading the fork with
`yield*` or `.join()` takes responsibility for the result. Until then,
the editor keeps unread cleanup failures. An ordinary refusal stays
local to the fork. [The busy wire](nightmare-press.md#when-the-wire-is-busy)
shows why this distinction matters even after a child has finished.

## Where the runtime ends

Yeet tracks delegated failures. An arbitrary `fetch`, clock read or write
in a generator has no entry in a general effect signature. For a model
that also describes a program’s requirements, see [Effect](https://effect.website/docs/v4/getting-started/the-effect-type).
For recovery across processes, see [Restate’s journal and replay rules](https://docs.restate.dev/services/versioning).

Yeet's [scheduler](testing.md) explores choices exposed by a test. It
runs the code again, including side effects. Keep durable operations at
the durable handler boundary. For example, a journaled step might run a
local Yeet scope, close its connection and return a serializable receipt.
Make the external write safe to repeat and decide explicitly which
`Left` values the handler should treat as completed business decisions.
A resolved failure value by itself conveys no retry policy to another system.

## The extraction test

Start with `yield* lookup(id)`. Extract the lookup into another function.
Can the caller still use exactly that line? Inspect the return channel.

| Implementation of `lookup`                              | What the caller receives                                                                                                              |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Function returning `Either`                             | `yield*` unwraps a success or publishes a failure.                                                                                    |
| Function returning a Yeet `DelegablePromise`            | The async caller delegates directly. An extra JS `async` wrapper produces an ordinary promise and loses that protocol.                |
| Raw generator ending in `return yield* left('missing')` | The failure reaches the runner. Code after the delegation stays unreachable.                                                          |
| Raw generator ending in `return left('missing')`        | The delegator receives a **value** of type `Left<'missing'>` and can continue. TypeScript rejects passing that generator to `either`. |
| Function returning a resource description               | A resource builder or scoped async generator opens it on delegation. Each use gets a fresh request.                                   |
| Async generator yielding rows                           | The caller wants items. Iterate with `for await` or `consume`.                                                                        |

If the lookup is the whole job, pass it to [a scope](concurrency.md#start-a-scope).
An ordinary callback can return an `Either` directly or through a promise.
The scope can see the settled branch in either case. Within a generator,
JavaScript still needs an iterable at `yield*`. Delegate a Yeet operation
directly or use `yield* await` for an ordinary promise of an `Either`.

The runner checks the generator it receives. JavaScript handles every
inner `yield*` before the runner can inspect a helper's return slot. If a
caller discards that slot, the outer type loses the evidence too. For a
reusable raw helper, check it directly with `either(lookup)` in a test
(for a parameterless lookup), or annotate its successful return type.
JavaScript callers still get the historical flattening at the outer boundary.

There is a second trap. `collect(function* () { yield right(42) })`
publishes one item. Change that to `yield* right(42)` and the collection
is empty. JavaScript delivers 42 to the expression and the generator
discards it. TypeScript can see otherwise identical generator signatures
after the expression result has been discarded. A general type-only fix
cannot be assumed.

### What can the type system enforce?

A delegated acquisition or spawn contributes its failure types to the
generator's yield channel. A manual pull of the iterator only produces
a request. The scope driving the generator supplies the owner and
resumes the generator with the result. The [packed consumer](../fixtures/package/consumer.mts)
checks that the public types require delegation.

The [payload tests](../src/payload.test.ts) exercise a different extraction.
Moving `open` from `acquire(open, close)` to `resource(open, close)`
preserves the value delivered to the caller and the identity passed to
cleanup. A description's success parameter is the delivered value.
A synchronous resource builder can delegate a promised dependency because
the owning acquisition driver waits on its behalf.

### What survives a successful return?

**Handling an outcome does not discharge another lifetime's obligations.**
Suppose a helper opens a lease on the caller's signal. The helper returns
a handle. Later the lease jams on close. If an inner `either` could consume
the acquisition and turn every opening failure into `Unavailable`, the
outer scope could still report `Jammed`, even though TypeScript had erased
it. A monitor started with `spawn` can outlive its helper the same way.

The [ownership tests](../src/ownership-boundaries.test.ts) exercise both
mistakes. An outstanding request and an already joined `Left` have
different types, even when they carry the same failure tag. Sequential
runners reject the request before starting work and unwind the generator.

### What can a failed generator still do?

After a delegated failure, the runner closes the generator with `return()`.
An enclosing `finally` can await a flush, dispose a local handle or delegate
an outcome. A successful `yield* right(value)` completes in the generator.
An acquisition needs the runner to send a handle back.

Resuming with `next(handle)` would also let an extracted generator finish
normally and its caller continue past the failed step. Starting the work
and withholding the handle would leave a half-executed cleanup. TypeScript
sees the same generator on normal return and failure, so it cannot tell
which path entered `finally`.

During this forced close, a suspended acquisition, resource description
or spawn contributes a suppressed `Rejected(TypeError)`. The runner keeps
closing outer frames and releases what the scope already owns. A normal
return still allows all three. The [unwind tests](../src/unwind.test.ts)
check both paths, including cancellation and synchronous builders.

### Which signal owns the failure?

The scope running `yield*` owns the work. A request can travel through
a closure, an extracted generator or a resource builder before it starts.

```ts
import { acquire, left, scoped } from '@big-time/yeet'

const answer = await scoped(async function* (parent) {
  const request = acquire(() => 1, { release: () => left({ _tag: 'Jammed' }) })
  const job = parent.fork(async function* () {
    return yield* request
  })
  const exit = await job.join()
  if (exit._tag === 'Left' && exit.error._tag === 'CleanupFailed') {
    if (exit.error.failures.every(({ cause }) => cause._tag === 'Jammed'))
      return 2
  }
  return yield* exit
})
// answer: Exit<never, 1 | 2, { readonly _tag: 'Jammed' }>
// Right(2)
```

The parent prepares the request. The child closes the lease before
the parent inspects the result. The parent accepts a jam only if it can
account for every failed release. A monitor started with `yield* spawn(…)`
inside the child interrupts that child.

To share a lease, delegate in the parent and
pass the handle to the child. `parent.fork(…)` still starts immediately
on the named parent. [Choose a lifetime](concurrency.md#keep-the-owner-visible)
before deciding which failures to handle.

### What if the last line starts a child?

```ts
import { left, scoped, spawn } from '@big-time/yeet'

const evening = await scoped(async function* () {
  yield* spawn(() => left({ _tag: 'Expired' }))
})
// evening: Exit<{ readonly _tag: 'Expired' }, void>
// Left({ _tag: 'Expired' })
```

The child can finish its work before the parent returns and still be
closing when the parent starts joining children. A successful body must
wait for that exit. Adding `return 42` above must leave the failure intact.
If a child is still working, normal shutdown asks it to stop. Use
`yield* handle.join()` when the parent needs it to finish the job.

## Who should close the press?

Use `await using` when the last reader finishes inside the block. When
a child can outlive that block, let the scope close the press. The
[lifetime tests](../src/native-ownership.test.ts) exercise both orders.

### Keep the handle inside a block

```ts
async function* readEdition() {
  await using file = yield* attempt(openFile)
  // file: Awaited<ReturnType<typeof openFile>>
  return yield* attempt(() => file.read())
}
```

This is the first choice for a local read. Callers delegate
`yield* readEdition()` and receive data. Change the helper to `return file`
and the caller receives a closed file. TypeScript accepts both. A delegated
generator's lexical block ends before the outer generator resumes.

Starting a child introduces a sharper distinction. A child reads
its ticket on cancellation after the parent fails.

| Owner                                         | Observed order                          |
| --------------------------------------------- | --------------------------------------- |
| `await using t = ticket()` in the parent body | Close ticket, child sees closed         |
| `const t = yield* acquire(ticket)`            | Child sees ticket, close ticket         |
| `await using t = yield* acquire(ticket)`      | Two owners call the same disposer twice |

A native disposable is an excellent way to **describe how to close**.
The scope can call that same method **after the last child**. The first
two rows differ even though both programs return the same failure.

### Can a block stop a child?

Yes. Pass `AbortSignal.any([child, stop.signal])` to an ordinary monitor.
A local async disposer can call `stop.abort()` and await the spawned
child's join. [Joulusauna](nightmare-joulusauna.md) uses this to fetch
the last bather before the stove closes.

Consider a monitor that returns `left('lost')` after a stop request. The [three programs](../src/native-ownership.test.ts) all wait
for it. What happens immediately after the block differs.

| How the monitor stops                                          | Next statement runs? | Outer result   |
| -------------------------------------------------------------- | -------------------- | -------------- |
| Disposer calls `stop.abort()` and awaits the join              | Yes                  | `Left('lost')` |
| Ordinary code calls `stop.abort()`, then `yield* child.join()` | No                   | `Left('lost')` |
| Nested scope returns and cancels its child                     | Yes                  | Success        |

The first two ask the monitor to finish while its scope is live. A native
disposer cannot propagate a returned outcome through the surrounding
generator. Use the explicit join before acting on success. In the third
case cancellation already won before the child produced its domain
refusal. A failed release still travels through cleanup.

### Build locally and hand off once

The method is [`AsyncDisposableStack.prototype.move()`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/AsyncDisposableStack/move).
`AsyncDisposable` is the protocol implemented by a disposable value.
The stack transfers its registered disposers, leaving the source spent.

```ts
async function* assemble() {
  await using stage = new AsyncDisposableStack() // stage: AsyncDisposableStack
  const file = stage.use(yield* attempt(openFile))
  const index = stage.use(yield* attempt(() => openIndex(file)))
  yield* acquire(() => stage.move())
  return index
}
```

The placement of `move()` matters. The receiver calls it inside its
acquisition callback. If it refuses to start after cancellation, the
local stack still owns the handles. Moving before offering the stack
would leave a gap if the receiver never called the factory.

Stage a group when partial assembly needs to roll back on leaving
the helper. For a single handle, [the ferry](nightmare-ferry.md)
can delegate `acquire(open, release)` directly. A connection that opens
after cancellation still gets released.

**What moves?** Disposal callbacks. A child monitor, its cancellation
signal, the shared cache and the authority to stop the parent still
belong to the original scope. A native stack has no typed channel for
a returned `Left`. TypeScript rejects that callback and JavaScript ignores
the value if forced. Yeet's explicit `{ release }` carries it into `Exit`.

### Who keeps the night watch?

A departing clerk can pass a key to reception. Can the clerk pass along
the task watching the lock? [The shift-change test](../src/shift-change.test.ts)
records when the monitor stops relative to the guest using the room.

| Arrangement                                 | Order on a completed stay | Where a failed lock goes                              |
| ------------------------------------------- | ------------------------- | ----------------------------------------------------- |
| Move a `DisposableStack` between two scopes | Watch, stop, use, close   | Native disposal has no channel for a returned failure |
| Delegate a builder to reception             | Watch, use, stop, close   | Typed release on reception’s exit                     |
| Keep the winner of `resource.first`         | Watch, use, stop, close   | Typed release through the retained owner              |

The last two rows take different routes. A builder opens directly in
the caller’s lifetime. A winning candidate keeps its own scope linked
to the caller. The test uses a single candidate to isolate retention.
[Competition between candidates](../src/resource-first.test.ts) also
has to join the losing monitors before delivery.

Try stopping reception during handoff, during use, during release or
after release. In the first two cases `Suppressed` keeps cancellation
and the failed lock together. Once the stay has succeeded, the same
failed lock produces `CleanupFailed`. The lock closes once in all four
orders, even when the guest never gets the key.

For [the hotel](nightmare-hotel.md), reception outlives both shifts.
Give it the printer from the start and let the clerks borrow it.
Moving an already running monitor between independent scopes would
also require deciding which scope can cancel it during the move.
Neither a builder nor `resource.first` reparents an arbitrary live task.

### Can a suspended generator be the resource?

Yes, with a catch. An async generator can bind a file with `await using`,
yield it once and stay suspended. A scope can acquire the generator as an
async disposable. Closing the scope calls its return path and the file
closes if the return completes. To keep the generator itself as a reader
inside a description, use `resource(() => right(rows()))`. A directly
returned generator is a builder.

The [native async iterator disposer](https://tc39.es/ecma262/multipage/control-abstraction-objects.html#sec-asynciteratorprototype-asyncdispose)
calls `return()` once. If a `finally` block yields another item, the
generator can remain suspended with its handle open. Awaiting a promise
in `finally` is fine. Yeet’s [unwind loop](../src/generator.ts) keeps
closing suspended frames until the generator finishes.

### Which failure survives?

Make the body refuse with `offline` and a lexical disposer throw `jam`.
With `return yield* left('offline')` the runner sees the failure before
JavaScript closes the block. The same rule holds on the first `return()`
and [after suspension](../src/unwind.test.ts).

| Runner    | Failure                                                     |
| --------- | ----------------------------------------------------------- |
| `either`  | `Rejected(Suppressed(offline, [Rejected(jam)]))`            |
| `scoped`  | `Suppressed(offline, [Rejected(jam)])`                      |
| `consume` | `StreamConsumerError(Suppressed(offline, [Rejected(jam)]))` |

With `return left('offline')`, the disposer runs before JavaScript
exposes the return value. The throw replaces it. No runner can recover
`offline` in this case. This is why the typed generator boundary rejects
returned outcomes even when there is no visible cleanup in the body.

### Why does the purser commit in the body?

A booking requires a printed ticket. The body returns, the printer jams
during its last flush and the ledger closes next. A finalizer that commits
on body success takes the passenger's money. A finalizer that checks
earlier releases rolls back. Both return `CleanupFailed`. Reverse the
release order and even the second policy takes the money.

The final `Exit` depends on every release. No individual release can read
it in advance. A commit inside cleanup also turns a definite refusal
like `Busy` into a cleanup failure, which stops retry.

[Make the prerequisite explicit](recipes.md#commit-after-the-ticket-prints).
An inner scope finishes printing before the outer body commits. The
[transaction tests](../src/transaction.test.ts) check the ledger writes
as well as the result, including a rollback that itself fails.

## Choosing a runner

Use [`either`](composition.md) for a sequence of fallible steps and
[`scoped`](concurrency.md) when a lifetime spans those steps.
For independent items, [`firstOf` and `collect`](reference.md) pull
outcomes from a source. [`validate`](../src/sequences.test.ts) lets a
helper delegate a check, use a successful value in a dependent step
and skip that step on failure while the caller continues checking.
[Standard Schema](composition.md#parse-with-an-existing-schema) owns parsing.

The [public surface](surface.md) explains why these choices are separate.
The [packed consumer](../fixtures/package/consumer.mts) checks the inferred
types a caller actually receives.
