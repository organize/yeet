[← README](../README.md) · [Documentation](./README.md)

# Build-Time Optimizer

Yeet's optional unplugin optimizer turns supported inline generators in
`either`, `validate`, `firstOf` and `collect` into ordinary JavaScript
branches and loops. It can [specialize `recover`](#recovering-a-payment)
even outside a generator. It also fuses yeet's own constructors and guards when
they are consumed immediately, removing intermediate `Either` values as well
as the generator. `capture(...)` is understood as a local outcome
boundary in lowered generators. If the plugin cannot prove the shape, it leaves
the original runtime call exactly where it found it.

Both the root `either` and the sequential `@big-time/yeet/flow` entry are
recognized. A transformed sequential flow imports its helpers from `/flow`.

### Recovering a payment

In [the ferry](../examples/nightmare-vii.mts), the bank may already have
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

The optimizer can simplify this in two steps.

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

The inliner checks bindings and accepts a limited set of statements and
arguments. Shadowed free names, shared producers, nested functions and
frame-sensitive operations such as `this` or `arguments` keep the producer
call. Static dispatch can still apply. [Benchmark and method](benchmarks.md#ferry-credit-recovery)

### Async steps

In an async `either`, the optimizer recognizes direct imports of `attempt`
from the root and `/flow`, including aliases. It evaluates both arguments in
order, then awaits the existing promise or calls and awaits the thunk inside a `try` block. On failure,
it returns a `Left` containing the mapped error or a `Rejected` value.
A mapper that throws yields `Rejected`. An exception while constructing
the mapper reaches any local catch first. The generated runner captures
uncaught exceptions just like the interpreter. A wrapper or local variable can hide an operation from
static analysis, so the generated code checks for an attempt step at runtime.

For `ensure(value, guard, onFail)`, generated code evaluates all three
arguments once in order. It calls the guard and only invokes the factory
on failure. A throw from either callback becomes `Rejected`.

A returned `Left` bypasses the mapper. A returned `Right` supplies its
payload. The generated code checks live outcomes with `isEither`, so
a serialized envelope remains ordinary data. The `scoped` runner always retains its runtime driver.

For `yield* recover(...)` and `yield* await` of `deadline`, `retry` or
`scoped`, a known import guarantees a settled outcome. The optimizer
keeps the `Left` check and awaits the success value. It leaves scope calls
intact and skips the check for an `Attempt`. Aliased imports qualify.
Shadowed functions and unknown wrappers retain the runtime check.
[Recovery measurements](benchmarks.md#recovery-deadlines-and-retries)
Keep `yield* signal.acquire(...)` and `yield* signal.spawn(...)` in that
runner. A nested sequential generator delegating to these methods also
stays on the runtime path. The transform cannot infer arbitrary helpers'
return types. Keep custom iterator delegation in a named generator outside
the inline transform.
[Two-step measurements](benchmarks.md#optimizing-two-attempts)

### Why a call stayed on the runtime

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
| `frame`, `finally`                  | Generator state or control flow that must be preserved            |
| `delegation`, `operand`, `position` | How and where the step is delegated                               |
| `check`, `statement`                | Validation checks or standalone yields in `firstOf` and `collect` |
| `handlers`                          | Recovery map keys and handler expressions                         |

Unrelated functions, shadowed imports and runtime-only APIs such as `scoped`
do not produce diagnostics. A lowered call can still contain runtime helpers.

### Configuration

```ts
// vite.config.ts
import yeet from '@big-time/yeet/unplugin/vite'

export default {
  plugins: [yeet()],
}
```

Adapter subpaths are available for Vite, Rollup, Webpack, Rspack, esbuild, and
Bun:

| Tool    | Import                            |
| ------- | --------------------------------- |
| Vite    | `@big-time/yeet/unplugin/vite`    |
| Rollup  | `@big-time/yeet/unplugin/rollup`  |
| Webpack | `@big-time/yeet/unplugin/webpack` |
| Rspack  | `@big-time/yeet/unplugin/rspack`  |
| esbuild | `@big-time/yeet/unplugin/esbuild` |
| Bun     | `@big-time/yeet/unplugin/bun`     |

The optimizer is binding-scoped, so aliased imports work while shadowed locals
keep their original behavior:

```ts
import { either as e, right } from '@big-time/yeet'

const result = e(function* () {
  return yield* right(42)
})

// inferred: Either<Rejected, number>
```

The optimizer understands a few yeet primitives deeply enough to erase the
whole produce-then-consume boundary:

```ts
import {
  capture,
  either,
  ensure,
  ensureNotNull,
  type Either,
} from '@big-time/yeet'

const result = either(function* () {
  const id = yield* ensureNotNull(input.id, () => 'MissingId' as const)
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

Conceptually, that becomes:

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

It lowers these proven shapes:

- direct `yield* someEither()` steps in `either`
- immutable `const` aliases initialized from a proven Either-producing call
- direct `yield* right(...)`, `yield* left(...)`, `yield* ensure(...)`, and
  `yield* ensureNotNull(...)` steps, with unnecessary intermediate `Either`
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
- direct `yield* check(someEither())` steps in `validate`
- direct `yield someEither` attempts in `firstOf` and `collect`

Async lowering awaits promised success payloads at the delegation site and
settles returned thenables before deciding whether the result is an `Either`.
A rejected promise can therefore reach the generator's surrounding `catch`.

Callbacks that capture their generator parameters in a nested function, read
lexical `this`, `arguments`, or `new.target`, or have control flow in a
`finally` block that could override a short-circuit use the runtime driver.

### Measured throughput

Each cell divides the generated fixture's throughput by the same fixture's
generator-runtime throughput. The benchmark checks both alternating inputs
and verifies that the generated module has no remaining references to the
imported combinators before starting the timer.

| Fixture                        | Node 26.8.1 | Bun 1.4.5 |
| ------------------------------ | ----------: | --------: |
| Single sync success            |      26.33× |     5.85× |
| Two sync successes             |       6.46× |     4.21× |
| Sync short-circuit             |      12.79× |    17.24× |
| Two async successes            |       2.12× |     2.89× |
| Async short-circuit            |       6.95× |     4.96× |
| Validation, both pass          |      11.19× |    13.13× |
| Validation, both fail          |      12.51× |     7.47× |
| First success on third attempt |       9.02× |    11.57× |
| Guards, success                |       6.36× |    10.86× |
| Guards, failure                |      11.20× |    11.85× |
| Capture, cached success        |       9.10× |    13.19× |
| Capture, fallback              |       6.74× |     4.48× |
| JSON document                  |       2.14× |     1.97× |
| NDJSON item loop               |       1.22× |     1.49× |
| SSE item loop                  |       1.19× |     1.27× |
| Collect 10 items               |       6.12× |     5.13× |
| Collect 100 items              |       3.85× |     4.44× |

The collect fixtures use braced loop bodies so both sizes qualify for lowering.
See the [benchmark guide](./benchmarks.md) for the timing profile and raw data.

### Cost of the correctness fixes

This historical comparison measured generated code before (`478ee18`)
and after the thenable correctness fixes on the same fixtures, dependencies
and quick profile. Each cell shows **before → after batches per second**. The async
fixture uses 64 invocations per batch and the three stream fixtures use 16.
These fixtures exercise ordinary success values. The new code also awaits
thenable payloads at async delegation and return sites.

| Fixture             |            Node 26.14.0 |                Bun 1.4.5 |
| ------------------- | ----------------------: | -----------------------: |
| Two async successes | 123,284 → 72,720 (-41%) |  129,953 → 92,205 (-29%) |
| JSON document       | 151,201 → 139,382 (-8%) | 228,725 → 202,893 (-11%) |
| NDJSON item loop    |    3,795 → 3,376 (-11%) |      6,825 → 6,246 (-8%) |
| SSE item loop       |     2,546 → 2,392 (-6%) |      3,996 → 3,980 (-0%) |

It bails on escaped `check`, `this`,
`arguments`, mutable or unproven indirect `yield*` values, non-`const` stream item bindings, stream helpers from other
modules, and expression positions where hoisting would change evaluation. The
runtime library remains the interpreter underneath, as dependable as a man in
a dark suit explaining how rain becomes a river.

---

[← Documentation](./README.md)
