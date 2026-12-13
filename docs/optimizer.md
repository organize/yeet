[← README](../README.md) · [Documentation](./README.md)

# Build-Time Optimizer

Yeet ships an optional unplugin optimizer. Your source stays the same; the
plugin looks for inline generator calls to `either`, `validate`, `firstOf`, and
`collect` that it can prove, then lowers them into plain early-return or
accumulator JavaScript. It also fuses yeet's own constructors and guards when
they are consumed immediately, removing intermediate `Either` values as well
as the generator. `raise.capture(...)` is understood as a local outcome
boundary in lowered generators. If the plugin cannot prove the shape, it leaves
the original runtime call exactly where it found it.

Both the root `either` and the sequential `@big-time/yeet/flow` entry are
recognized. A transformed sequential flow imports its helpers from `/flow`.

### Async steps

In an async `either`, the optimizer recognizes direct imports of `attempt`
from the root and `/flow`, including aliases. It evaluates both arguments in
order, then invokes and awaits the thunk inside a `try` block. On failure,
it returns a `Left` containing the mapped error or a `Rejected` value.
A mapper that throws yields `Rejected`. An exception while constructing
the mapper reaches any local catch first. The generated runner captures
uncaught exceptions just like the interpreter. A wrapper or local variable can hide an operation from
static analysis, so the generated code checks for a lazy step at runtime.

The same optimization applies to `yield* await raise(() => work())` when
the argument is an inline function. Existing promises and ambiguous overloads
still use `raise`. The `scoped` runner always retains its runtime driver.

For `yield* recover(...)` and `yield* await` of `deadline`, `retry` or
`scoped`, a known import guarantees a settled outcome. The optimizer
keeps the call and the `Left` check, then awaits the success value. It
can omit the check for a lazy `Attempt`. Aliased imports qualify.
Shadowed functions and unknown wrappers retain the runtime check.
[Recovery measurements](benchmarks.md#recovery-deadlines-and-retries)
Keep `yield* signal.acquire(...)` and `yield* signal.spawn(...)` in that
runner. A nested sequential generator delegating to these methods also
stays on the runtime path. The transform cannot infer arbitrary helpers'
return types. Keep custom iterator delegation in a named generator outside
the inline transform.
[Two-step measurements](benchmarks.md#optimizing-two-attempts)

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
import { either, ensure, ensureNotNull, type Either } from '@big-time/yeet'

const result = either(function* ({ raise }) {
  const id = yield* ensureNotNull(input.id, () => 'MissingId' as const)
  yield* ensure(id.length > 0, () => 'EmptyId' as const)
  const cached = raise.capture(readCache(id))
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
import { left, raise, right } from '@big-time/yeet'

const lowered = (() => {
  const id = input.id
  if (id == null) return left('MissingId' as const)
  if (!(id.length > 0)) return left('EmptyId' as const)
  const cached = raise.capture(readCache(id))
  return right({ id, cached })
})()
// inferred:
// Either<
//   "MissingId" | "EmptyId" | Rejected,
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
- local `raise.capture(...)` outcome boundaries through either `raise` or
  `{ raise }` callback parameters
- direct `yield* await somePromiseReturningEither()` steps in async `either`,
  including bounded stream helpers like `json(body)` and `collectText(stream)`
- direct `yield* next` steps where `next` is a `const` binding from
  `for await (const next of ndjson(...) | sse(...) | lines(...) | chunks(...))`
- loops over immutable aliases of those stream helpers, including
  `const payments = ndjson(body, { reviver })`. Record recovery and exact JSON
  integers use the same stream parser in both execution paths.
- callable `raise` parameters written as either `raise` or `{ raise }`, including
  aliases such as `{ raise: fail }`, when no scoped signal is requested
- statically primitive final returns without a redundant structural `Left` check
- direct `yield* check(someEither())` steps in `validate`
- direct `yield someEither` attempts in `firstOf` and `collect`

Async lowering awaits promised success payloads at the delegation site and
settles returned thenables before deciding whether the result is a `Left`.
A rejected promise can therefore reach the generator's surrounding `catch`.

Callbacks that capture their generator parameters in a nested function, read
lexical `this`, `arguments`, or `new.target`, or have control flow in a
`finally` block that could override a short-circuit use the runtime driver.

### Measured throughput

Each cell divides the generated fixture's throughput by the same fixture's
generator-runtime throughput. The benchmark checks both alternating inputs
and verifies that the generated module has no remaining references to the
imported combinators before starting the timer.

| Fixture                        | Node 26.14.0 | Bun 1.4.5 |
| ------------------------------ | -----------: | --------: |
| Single sync success            |       30.11× |     4.97× |
| Two sync successes             |        8.31× |     3.62× |
| Sync short-circuit             |       11.22× |    11.26× |
| Two async successes            |        5.23× |     3.84× |
| Async short-circuit            |        6.95× |     5.60× |
| Validation, both pass          |       10.47× |    10.62× |
| Validation, both fail          |        9.58× |     8.49× |
| First success on third attempt |       11.76× |     8.62× |
| Guards, success                |        9.64× |    10.64× |
| Guards, failure                |       13.10× |    10.44× |
| Capture, cached success        |        9.66× |     7.72× |
| Capture, fallback              |        8.86× |     4.29× |
| JSON document                  |        2.07× |     2.02× |
| NDJSON item loop               |        1.26× |     1.40× |
| SSE item loop                  |        1.18× |     1.32× |
| Collect 10 items               |        6.41× |     4.70× |
| Collect 100 items              |        3.62× |     4.41× |

The collect fixtures use braced loop bodies. In the previous benchmark the
unbraced loops took the runtime fallback on both sides of the comparison.
See the [benchmark guide](./benchmarks.md) for the timing profile and raw data.

### Cost of the correctness fixes

A separate run compared generated code from the previous optimizer
(`478ee18`) with this revision on the same fixtures, dependencies, and quick
profile. Each cell shows **previous → current batches per second**. The async
fixture uses 64 invocations per batch and the three stream fixtures use 16.
These fixtures exercise ordinary success values. The new code also awaits
thenable payloads at async delegation and return sites.

| Fixture             |            Node 26.14.0 |                Bun 1.4.5 |
| ------------------- | ----------------------: | -----------------------: |
| Two async successes | 123,284 → 72,720 (-41%) |  129,953 → 92,205 (-29%) |
| JSON document       | 151,201 → 139,382 (-8%) | 228,725 → 202,893 (-11%) |
| NDJSON item loop    |    3,795 → 3,376 (-11%) |      6,825 → 6,246 (-8%) |
| SSE item loop       |     2,546 → 2,392 (-6%) |      3,996 → 3,980 (-0%) |

It bails on escaped `raise` / `check`, `this`,
`arguments`, mutable or unproven indirect `yield*` values, non-`const` stream item bindings, stream helpers from other
modules, and expression positions where hoisting would change evaluation. The
runtime library remains the interpreter underneath, as dependable as a man in
a dark suit explaining how rain becomes a river.

---

[← Documentation](./README.md)
