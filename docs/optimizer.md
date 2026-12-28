[Guide](README.md) · [Recipes](recipes.md) · [Benchmarks](benchmarks.md)

# Build-time optimizer

Use the optional plugin when profiling points to a hot generator. It turns
supported inline calls to `either`, `validate`, `firstOf`, `collect`, `recover` and `all` into
ordinary JavaScript branches and loops. Your source and inferred types stay
the same. Unsupported calls keep running through Yeet.

Start with a [measurement](benchmarks.md#ferry-credit-recovery). A loop
checking 60,000 fares can benefit from removing intermediate results.
A single network request will mostly be waiting for the ferry.

## Configuration

```ts
// vite.config.ts
import yeet from '@big-time/yeet/unplugin/vite'
// yeet: YeetPluginAdapter

export default {
  plugins: [yeet()],
}
```

For a different build tool, use its adapter in the plugin list.

| Tool    | Import                            |
| ------- | --------------------------------- |
| Vite    | `@big-time/yeet/unplugin/vite`    |
| Rollup  | `@big-time/yeet/unplugin/rollup`  |
| Webpack | `@big-time/yeet/unplugin/webpack` |
| Rspack  | `@big-time/yeet/unplugin/rspack`  |
| esbuild | `@big-time/yeet/unplugin/esbuild` |
| Bun     | `@big-time/yeet/unplugin/bun`     |

The plugin follows imported bindings. An alias like `e` works. A local
function with the same name stays untouched.

```ts
import { either as e, right } from '@big-time/yeet'

const result = e(function* () {
  return yield* right(42)
})

// inferred: Either<Rejected, 42>
```

## What gets optimized?

The plugin recognizes imports from the root and `@big-time/yeet/flow`.
An optimized sequential flow keeps its helpers on `/flow` when imported
there. Consider a cache lookup with two guards.

```ts
import { capture, either, ensure, type Either } from '@big-time/yeet'

const result = either(function* () {
  const id = yield* ensure(
    input.id,
    (item) => item != null,
    () => 'MissingId' as const,
  )
  yield* ensure(id.length > 0, () => 'EmptyId' as const)
  const cached = capture(readCache(id))
  return { id, cached }
})
// inferred:
// Either<
//   "MissingId" | "EmptyId" | Rejected,
//   { id: string; cached: Either<CacheError, Cached> }
// >
```

Here is the success path and the two early exits, with the outer exception handling omitted.

```ts
import { left, capture, right } from '@big-time/yeet'

const lowered = (() => {
  const id = input.id
  if (id == null) return left('MissingId' as const)
  if (!(id.length > 0)) return left('EmptyId' as const)
  const cached = capture(readCache(id))
  return right({ id, cached })
})()
// inferred for this simplified sketch:
// Either<
//   "MissingId" | "EmptyId",
//   { id: string; cached: Either<CacheError, Cached> }
// >
```

The actual lowering preserves JavaScript evaluation order and lazy error
construction, including evaluating a guard's callback expression on success but
only calling it on failure. Tiny details, yes. Tiny details are where compilers
hide the knives.

For an immediate `await parse(schema, input)`, the optimizer skips installing
iterator support on the promise. This also applies to direct imports of
`either`, `scoped`, `deadline`, `retry` and the stream drains `bytes`, `text`,
`json`, `consume` and `collectText`. Saved, returned, chained and directly
delegated promises keep their iterator. The shortcut keeps the same await
and can apply even when a diagnostic explains why a generator stays intact.

Async generators use the runtime by default. Removing a suspension can
change whether a queued cancellation is visible to the next statement.
For experiments on isolated workloads, pass `yeet({ experimentalAsync: true })`.
This applies to all eligible async generators in the build. Avoid it when
ordering with other promises, timers or shared state affects the result.

The following patterns qualify for lowering, with async cases requiring the opt-in.

- direct `yield* someEither()` steps in `either`
- immutable `const` aliases initialized from a proven Either-producing call
- direct `yield* right(...)`, `yield* left(...)` and both forms of
  `yield* ensure(...)`, with unnecessary intermediate `Either`
  values fused away
- local `capture(...)` outcome boundaries
- direct `yield* await somePromiseReturningEither()` steps in async `either`,
  including bounded stream helpers like `json(body)` and `collectText(stream)`
- direct `yield* next` steps where `next` is a `const` binding from
  `for await (const next of ndjson(...) | sse(...) | lines(...) | chunks(...))`
- loops over immutable aliases of those stream helpers, including
  `const payments = ndjson(body, { reviver })`. Record recovery and exact JSON
  integers use the same stream parser in both execution paths.
- statically primitive final returns without a redundant outcome check
- direct `yield* check(...)` steps in `validate` with fresh successes or
  statically plain refusals. The optimizer also recognizes local function
  declarations with a single return of those candidates.
- direct `yield someEither` statements in inline `collect` generators
- inline `firstOf` searches yielding fresh `right(...)` or `left(...)` with a
  statically plain failure payload, including conditional choices between them.
  Forwarded outcomes stay on the runtime so a failed release survives fallback.

For `firstOf` and `collect`, a `using` declaration or a yield inside
`try` or `for...of` keeps the generator on the runtime. A forced return
can run a disposer, a finalizer or a nested iterator close. Yeet needs
to know whether a defect occurred while pulling or closing.

Ordinary [iterable sources](composition.md#ordered-fallback-with-firstof)
need no generator transformation. Passing one to `firstOf` or `collect`
does not count as a missed optimization.

Async lowering awaits promised success payloads at the delegation site and
settles returned thenables before deciding whether the result is an `Either`.
A rejected promise can therefore reach the generator's surrounding `catch`.
For `attempt`, both direct and saved steps await a promised payload inside
the attempt's rejection handler. Lowering reuses the same step and avoids
a second await.

Callbacks that capture their generator parameters in a nested function, read
lexical `this`, `arguments`, or `new.target`, or have control flow in a
`finally` block that could override a short-circuit use the runtime driver.

The optimizer follows known Yeet imports, immutable aliases and local
functions whose return expressions produce supported steps. Generators,
unrecognized imports, injected functions and method calls keep native
delegation. This matters when an extracted helper opens a handle in its
body and releases it in `finally`. Reading `_tag` would skip both.
A catch that can intercept a cleanup failure also keeps the driver.

## Why a call stayed on the runtime

Pass `onBailout` to any adapter to see which recognized calls the optimizer
skipped. A file can produce diagnostics even if none of its calls change.
The callback is synchronous and opt-in. A throw from the callback is ignored.

```ts
import yeet from '@big-time/yeet/unplugin/vite'

const plugin = yeet({
  onBailout(event) {
    // event: YeetBailout
    const { id, line, column, combinator, reason, message } = event
    console.warn(`${id}:${line}:${column} ${combinator} [${reason}] ${message}`)
  },
})
```

For example, `return 1 + (yield* read())` gives a `position` diagnostic.
Here it is safe to put `const value = yield* read()` on its own line and
then `return 1 + value`. Take care with side effects. Moving a step ahead of
`charge() + (yield* read())` would change which operation runs first.

The line and column start at one and point to the call in the plugin input.
Aliases report the original combinator name. Filter on `reason` for tooling
and show `message` to the developer. Import `YeetBailout` from
`@big-time/yeet/unplugin` for a standalone reporter.

| Reason                              | What to inspect                                                   |
| ----------------------------------- | ----------------------------------------------------------------- |
| `generator`, `async`, `parameters`  | Inline generator shape and supported parameters                   |
| `scheduling`                        | Async generator kept on the runtime to preserve microtask order   |
| `frame`, `finally`                  | Generator state or control flow that must be preserved            |
| `delegation`, `operand`, `position` | How and where the step is delegated                               |
| `check`, `statement`                | Validation checks or standalone yields in `firstOf` and `collect` |
| `cleanup`                           | A `validate` or `firstOf` input may carry release failures        |
| `close`                             | Iterator shutdown needs a separate failure boundary               |
| `handlers`                          | Recovery map keys and handler expressions                         |

Unrelated functions, shadowed imports and runtime-only APIs such as `scoped`
do not produce diagnostics. A lowered call can still contain runtime helpers.

## Recovering a payment

In [the ferry](../examples/nightmare-ferry.mts), the bank may already have
paid a passenger. Only a duplicate needs the amount checked.

```ts
return recover(issueCredit(books, ticket), {
  AlreadyPaid: (prior) =>
    either(function* () {
      yield* ensure(prior.cents === ticket.cents, () => ({
        _tag: 'DisputedFare',
        id: prior.id,
        paid: prior.cents,
        due: ticket.cents,
      }))
      return ticket
    }),
})
// Inferred return: Either<DisputedFare | Rejected, Ticket>
```

The optimizer can simplify this in three steps.

1. **Static dispatch.** An inline object of distinct, literal keys and
   arrow handlers becomes a tag switch. The producer runs once before
   the recovery boundary. A success or an unmatched failure keeps its
   identity. A match reads the error again for the selected handler,
   as the interpreter does. Throwing tag lookups and handler defects
   become `Rejected`. Computed keys, getters, methods, spreads, reserved
   tags and dynamic maps keep the runtime call.
2. **Local producer inlining.** For a direct `return recover(...)` with
   one handler, the optimizer recognizes a private, single-use module
   function with one matching literal `left({ _tag: … })` branch and
   a final `right(...)`. The success path returns directly. The failure
   path sends the payload straight to the handler, skipping the temporary
   `Left` and tag switch. A nullish handler result reconstructs the
   original failure. The generated handler runs outside the producer's
   local bindings. The original declaration remains available for the
   bundler to tree-shake.
3. **Guard inlining.** If the handler takes a single name and immediately
   returns a synchronous `either` like the one above, the amount check
   becomes an `if` in the recovery block. A second `yield* ensure(...)`
   adds another `if`. The first refusal wins. Its error expression runs
   only on failure. The handler, generator and factory calls disappear.
   A thrown check or factory still gives `Rejected`. A returned live
   outcome keeps its identity.

The third step requires a sequence of two-argument guards with inline,
parameterless expression arrows and a final return. Local catches,
finalizers and frame-sensitive expressions keep their own boundaries.
[Watch the purser retry a credit](nightmare-manifest.md) to see why
the identity of the payment matters.

The inliner checks bindings and accepts a limited set of statements and
arguments. Shadowed free names, shared producers, nested functions and
frame-sensitive operations such as `this` or `arguments` keep the producer
call. Static dispatch can still apply. [Benchmark and method](benchmarks.md#ferry-credit-recovery)

## Joining known successes

When every element of an array is a fresh `right(...)`, the plugin can
build the result in one go.

```ts
import { all, right } from '@big-time/yeet'

const fares = all([right(70), right(90)])
// fares: Either<Rejected, [70, 90]>
```

The generated call is `right([70, 90])`. Each expression still runs once,
left to right. A promise inside `right` stays a payload. A spread, a hole,
a task or an existing outcome keeps the ordinary join, which can observe
pending work and preserve cleanup failures.

## Async steps

With `experimentalAsync`, the optimizer recognizes direct imports of
`attempt` from the root and `/flow`, including aliases. It evaluates the
original call and awaits the same step as the runtime iterator. This keeps
the suspension between completing the operation and resuming user code.
An exception while constructing the mapper reaches any local catch first.
A mapper that throws yields `Rejected`. A wrapper or local variable can hide
an operation from static analysis, so generated code also checks for an
attempt step at runtime.

For a delegated Yeet outcome promise such as `yield* parse(schema, input)`,
generated code awaits the native promise before handling the outcome.
Lowered async flows also return a delegable promise. Build them with
the matching version of the Yeet runtime.

The lowered body awaits an explicit return inside the user's cleanup
boundary. The caller observes the result after the finalizers finish.
Synchronous delegates resolve their payload before delivering the step.
On an early `Left`, the generated code also closes the synchronous iterator.
The asynchronous attempt cursor has no return method.

The [differential tests](../src/unplugin/transform.test.ts) queue cancellation
at 16 successive positions across 22 bodies. They compare disposal, `finally`
and caller resumption with the interpreter on Node and Bun. Keep the opt-in
limited to known Yeet operations. A call to an arbitrary iterable can look
like a call returning an `Either`, and the transform cannot prove its protocol.
[Throughput and promise counts](benchmarks.md#wrapped-async-attempts) vary by path.

For `ensure(value, guard, onFail)`, generated code evaluates all three
arguments once in order. It calls the guard and only invokes the factory
on failure. A throw from either callback becomes `Rejected`.

A returned `Left` bypasses the mapper. A returned `Right` supplies its
payload. The generated code checks live outcomes with `isEither`, so
a serialized envelope remains ordinary data. The `scoped` runner always retains its runtime driver.

Recovery accepts pending inputs and handlers. The static switch handles
settled inputs and falls back to runtime dispatch for promises. It observes
a returned promise even if the handler lacks an `async` keyword.
Both paths use the same handler. Nesting six recoveries emits six dispatch
sites, one for each decision in the source.

For `yield* await` of `recover`, `deadline`, `retry` or
`scoped`, a known import guarantees a settled outcome. The optimizer
keeps the `Left` check and awaits the success value. It leaves scope calls
intact and skips the check for an `Attempt`. Aliased imports qualify.
Shadowed functions and unknown wrappers keep native delegation.

Keep `yield* acquire(...)` and `yield* spawn(...)` inside a scoped generator. A nested sequential generator delegating to these functions also
stays on the runtime path. The transform leaves custom iterator delegation intact.
[Measure async steps](benchmarks.md#more-workloads)

---

[Guide](README.md) · [Measure the optimizer](benchmarks.md#ferry-credit-recovery)
