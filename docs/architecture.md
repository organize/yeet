[Guide](README.md) · [Roadmap](roadmap.md)

# What runs a Yeet program?

Consider an evening paper delivered twice. A TypeScript program picked a
press, printed the paper, lost the receipt and tried again. Three questions
about this incident lead to different designs.

| Question                                               | Where to look                                                                                                                                                                                                                                                               |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What does this program need in order to run?           | [Effect](https://effect.website/docs/v4/getting-started/the-effect-type) represents a lazy program as `Effect<Success, Error, Requirements>`. Its runtime interprets the description. [Scopes](https://effect.website/docs/v4/resource-management/scope) manage finalizers. |
| What can a new process recover after a crash?          | [Restate](https://docs.restate.dev/foundations/key-concepts) journals durable operations. [Replay](https://docs.restate.dev/services/versioning) constrains which operations a handler can perform and in what order.                                                       |
| What is still alive when this call gives me an answer? | Yeet tracks a local call, the work it owns, the value or failure that gets out and what happened while closing. The [press experiment](nightmare-press.md) makes the caller supply the publication key.                                                                     |

These questions overlap. Effect also handles interruption. Restate also
propagates failures. The choice for Yeet is **where to put the boundary**.

A Yeet program is ordinary executing JavaScript. Calling an async `either`
starts work. An `OutcomePromise` lets multiple callers observe one operation.
A thunk can start fresh work. A `Resource` is a lazy description because
the owner has to be chosen later. Turning all four into one lazy program
would erase distinctions the caller needs.

Yeet **has a runtime**. [Generator drivers](../src/generator.ts) decide
whether to resume or unwind. [Scopes](../src/scope.ts) track children,
readers, acquisitions and disposal. The [acquisition driver](../src/scope-resource.ts)
also interprets a resource builder's small set of steps. In that limited sense Yeet
handles effects. Its types track selected failures and results. An
arbitrary call to `fetch`, a clock read or a write inside a generator has
no entry in a general effect signature. Dependencies stay in parameters
and closures.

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
| Function returning a live `Either`                      | `yield*` unwraps a success or publishes a failure.                                                                                    |
| Function returning a Yeet `OutcomePromise`              | The async caller delegates directly. An extra JS `async` wrapper produces an ordinary promise and loses that protocol.                |
| Raw generator ending in `return yield* left('missing')` | The failure reaches the runner. Code after the delegation stays unreachable.                                                          |
| Raw generator ending in `return left('missing')`        | The delegator receives a **value** of type `Left<'missing'>` and can continue. TypeScript rejects passing that generator to `either`. |
| Async generator yielding rows                           | The caller wants items. Iterate with `for await` or `consume`.                                                                        |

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
generator's yield channel. A direct `.next()` could start exactly the
same work while hiding those types. The [packed consumer](../fixtures/package/consumer.mts)
checks that these methods are absent from both steps. No runtime wrapper
is needed. JavaScript still exposes `[Symbol.asyncIterator]()`, and
TypeScript cannot forbid a determined caller from pulling that iterator
or discarding the return value with `for await`.

The [payload tests](../src/payload.test.ts) exercise a different extraction.
Moving `open` from `s.acquire(open, close)` to `resource(open, close)`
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

The [ownership tests](../src/ownership-boundaries.test.ts) run those
counterexamples and check the safe alternatives. A type-only marker on
the yielded `Left` distinguishes steps that leave work with an owner.
The same tag can occur in an already joined child and a live monitor.
Keeping their yields distinct prevents TypeScript from merging away
that distinction. The marker adds no field to a runtime outcome.

This check identifies the kind of step. It cannot prove which signal a
closure captured. Inside a child, acquire and spawn on the signal the
child received. Explicit casts and manual iteration can also bypass
the check. [Choose a lifetime](concurrency.md#keep-the-owner-visible)
before deciding which failures to handle.

### Which signal owns the failure?

A child can accidentally close over its parent's signal. The following
experiment changes just the receiver of `acquire`. With the code as written,
the child closes its lease before the recovery handler runs.

```ts
import { left, recover, right, scoped } from '@big-time/yeet'

const answer = await scoped(async function* (parent) {
  const job = parent.fork(async function* (child) {
    yield* child.acquire(() => 1, { release: () => left({ _tag: 'Jammed' }) })
    return 1
  })
  return yield* recover(job, { Jammed: () => right(2) })
})
```

| Receiver inside the child | Order                                      | Parent result  |
| ------------------------- | ------------------------------------------ | -------------- |
| `child.acquire`           | Release fails, handler runs, parent gets 2 | `Right(2)`     |
| `parent.acquire`          | Parent gets 1, then its own release fails  | `Left(Jammed)` |

In 0.14 TypeScript excludes a **direct** `Jammed` from the parent's result
in both versions. It can still occur inside `Suppressed`. The second row
exposes a gap between the inferred type and the actual owner. Calling
`parent.spawn` inside the child can likewise attach a monitor failure to
the parent without its type reflecting that failure.

For a child-owned lease, extract the task outside the parent closure and
use the signal passed to the task. For a shared lease, acquire it in the
parent body and pass the handle to the child. In both cases the generator
that delegates acquisition also owns the eventual release.

## Who should close the press?

These probes run on Node and Bun in [native-ownership.test.ts](../src/native-ownership.test.ts).
They deliberately include unsafe programs. The test names describe
observations, including several we want to change.

### Keep the handle inside a block

```ts
async function* readEdition() {
  await using file = yield* attempt(openFile)
  return yield* attempt(() => file.read())
}
```

This is the first choice for a local read. Callers delegate
`yield* readEdition()` and receive data. Change the helper to `return file`
and the caller receives a closed file. TypeScript accepts both. A delegated
generator's lexical block ends before the outer generator resumes.

Starting a child introduces a sharper distinction. We made the child
read its ticket on cancellation after the parent failed.

| Owner                                         | Observed order                          |
| --------------------------------------------- | --------------------------------------- |
| `await using t = ticket()` in the parent body | Close ticket, child sees closed         |
| `const t = yield* s.acquire(ticket)`          | Child sees ticket, close ticket         |
| `await using t = yield* s.acquire(ticket)`    | Two owners call the same disposer twice |

A native disposable is an excellent way to **describe how to close**.
The scope can call that same method **after the last child**. The first
two rows differ even though both programs return the same failure.

### Build locally and hand off once

The method is [`AsyncDisposableStack.prototype.move()`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/AsyncDisposableStack/move).
`AsyncDisposable` is the protocol implemented by a disposable value.
The stack transfers its registered disposers, leaving the source spent.

```ts
async function* assemble(s: ScopeSignal) {
  await using stage = new AsyncDisposableStack()
  const file = stage.use(yield* attempt(openFile))
  const index = stage.use(yield* attempt(() => openIndex(file)))
  yield* s.acquire(() => stage.move())
  return index
}
```

The placement of `move()` matters. The receiver calls it inside its
acquisition callback. If it refuses to start after cancellation, the
local stack still owns the handles. Moving before offering the stack
would leave a gap if the receiver never called the factory.

We observed local rollback on failure, reverse disposal on cancellation
before transfer, and a live handle in the caller after transfer. This is
a useful alternative to a resource builder for one-off assembly. Often
two direct `s.acquire` calls are even simpler. Staging earns its keep
when rollback should occur on leaving the helper block.

**What moves?** Disposal callbacks. A child monitor, its cancellation
signal, the shared cache and the authority to stop the parent still
belong to the original scope. A native stack has no typed channel for
a returned `Left`. TypeScript rejects that callback and JavaScript ignores
the value if forced. Yeet's explicit `{ release }` carries it into `Exit`.

Keep `resource.first` for competition between live owners. Moving a stack
alone cannot preserve a winner's monitor. See [the retained owner](../src/resource-first.ts)
and the [tests for nested winners](../src/resource-first.test.ts).
Do not add a public `move` method to Yeet on this evidence.

### Can a suspended generator be the resource?

Yes, with a catch. An async generator can bind a file with `await using`,
yield it once and stay suspended. A scope can acquire the generator as an
async disposable. Closing the scope calls its return path and the file
closes. This design still needs a first pull, an empty case, a rule for a
second yield and a typed failure protocol.

The [native async iterator disposer](https://tc39.es/ecma262/multipage/control-abstraction-objects.html#sec-asynciteratorprototype-asyncdispose)
calls `return()` once. Our generator yielded again inside `finally`.
After native disposal its ticket was **still open**. Another `return()`
closed it. Awaiting a promise in `finally` is fine. Yielding another item
is the boundary. Yeet's [unwind loop](../src/generator.ts) has a real job.
Keep this experiment out of the API.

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

With the old `return left('offline')`, the disposer runs before JavaScript
exposes the return value. The throw replaces it. No runner can recover
`offline` in this case. This is why the typed generator boundary rejects
returned outcomes even when there is no visible cleanup in the body.

## Restructuring order

1. **Preserve an observed failure across every unwind.** Covered by the
   [runtime](../src/unwind.test.ts), [stream](../src/stream.test.ts) and
   [optimizer comparisons](../src/unplugin/transform.test.ts).
2. **Make helpers safe to extract.** The [packed consumer](../fixtures/package/consumer.mts)
   checks that sequential, scoped, worker, stream and resource generator
   boundaries reject returned outcomes. Ordinary functions still return
   `Either`. See [the extraction test](#the-extraction-test) for the limit.
3. **Separate item consumers from step runners.** [One loop](../src/combinators.ts)
   now pulls outcomes for both `firstOf` and `collect`. Generator functions
   supply a lazy source and remain eligible for inline optimization.
   [The extraction tests](../src/sequences.test.ts) show why `validate`
   keeps its runner. A helper can delegate a check, receive a typed budget,
   skip dependent work on failure and let the caller check the signature.
   The yielded type carries every possible failure across that extraction.
   A partition would lose the link between the budget and its use.
   [Standard Schema](composition.md#parse-with-an-existing-schema) owns parsing.
4. **Share the rules for opening and closing.** Use block ownership when
   the handle stays local. A direct acquisition and a [description](../src/resource.ts)
   both register cleanup with the owning scope before delivering a handle.
   Both join work already started, even if opening it triggered cancellation.
   The [driver](../src/scope-resource.ts) keeps each await in its caller's
   frame. A single async loop for builders and one-off factories increased
   allocation for ordinary calls. Parallel branches now skip the public
   cursor entirely. Compare the [ownership tests](../src/acquisition.test.ts)
   and [measurements](benchmarks.md#shared-acquisition-rules).
5. **[Teach by execution boundary](surface.md).** A reader should be able to follow a
   refusal from a helper through a stream, scope and trace. Put the
   lifetime choice before the catalogue of methods. Keep the compiler
   optional and test the packed consumer, including inferred types.
