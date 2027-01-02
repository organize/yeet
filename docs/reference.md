[Guide](README.md) · [Recipes](recipes.md) · [Quick start](../README.md#quick-start)

# API reference

Import from `@big-time/yeet` unless a section names a subpath.
[Start with a working example](../README.md#quick-start) if you're new to Yeet.

[Results](#core) · [Runners](#generator-runners) · [Concurrency](#concurrency) ·
[Guards and async helpers](#guards-and-async-helpers) · [Schemas](#serialization-and-schemas) ·
[Streams](#streams-and-bytes) · [Diagnostics](#diagnostics) · [Testing](#testing) · [Build plugin](optimizer.md#configuration)

## Read an inferred type

| Type                  | Meaning                                                                    |
| --------------------- | -------------------------------------------------------------------------- |
| `Either<E, A>`        | An ordinary refusal or success                                             |
| `Exit<E, A>`          | `Either<ExitError<E>, A>` for scoped work                                  |
| `ExitError<E>`        | Domain errors plus `Aborted`, `Rejected`, `CleanupFailed` and `Suppressed` |
| `DelegablePromise<T>` | [Await or delegate an async result](composition.md#delegate-or-inspect)    |
| `Child<T>`            | A handle with `join()`, which returns a `DelegablePromise<T>`              |
| `Fork<T>`             | A child you can also delegate directly                                     |
| `InferE<Result>`      | All failures a caller can observe                                          |
| `InferA<Result>`      | The success payload                                                        |

For a sync or async function `load`, use `InferA<ReturnType<typeof load>>`
and `InferE<ReturnType<typeof load>>`. For scoped work the latter includes
cancellation and cleanup. A `Resource<E, A, R>` describes what can fail
while opening, the acquired value and any typed release failures, respectively.

Use `Exit<E, A, Release>` when a scope has typed release failures.
For example, `Exit<Busy, Receipt, Jam>` can report `Busy` directly.
A `Jam` appears inside a cleanup report. The optional fourth and fifth
parameters describe cancellation reasons and rejection causes. A successful body
with a failed release returns `Left(CleanupFailed)`. A failed body with a
failed release returns `Left(Suppressed)`. Both carry a nonempty list of
incidents. Read each incident's `cause` to see what failed.

Most scopes infer an `Exit`. There’s one wrinkle after recovery. Suppose
you handle `Busy` but leave `Suppressed<Busy, Jam>` intact. Writing
`Exit<Busy, …>` would put a standalone `Busy` back on the menu. TypeScript
keeps the more precise `Either` in that case.

A `Child<T>` lets you call `join()` to read its result. A `Fork<T>` also
supports `yield* job` directly. See [child ownership](concurrency.md) for
what happens when the child fails.

If you publish declarations, export the inferred helper directly. TypeScript
can reference requests such as `ResourceStep` and `OwnedStep` through the
type-only `@big-time/yeet/protocol` entry. You don’t need to import them
to preserve a [typed release](concurrency.md#return-a-failure-from-release).

## Where failures become values

Use `capture(() => read())` or `yield* attempt(() => read())` when starting
an operation can throw. JavaScript evaluates `read()` before calling
`capture(read())`. No runner can intercept an exception that happens before
it receives control. The same applies to getters in expressions passed as
arguments. Use `parse` to capture a validator defect and wrap
`JSON.stringify` in `capture` when a payload can have a throwing `toJSON`.

`all` and `collect` include `Rejected` for defects reading inputs and
their payloads. `collect` keeps the other successes. `fromJSON` also
reports unreadable envelope fields as `Rejected`. Use a schema when you
need to verify the envelope and payloads.

## Core

Use `result._tag === 'Left'` to narrow a known result. TypeScript also
narrows arrays in `results.filter(item => item._tag === 'Right')`.
The root exports `Left` and `Right` as types. Import the constructors for
`instanceof`, the two branch predicates and `eitherTag` from
`@big-time/yeet/result`. [Why the imports are split](surface.md).

| API                 | Description                                           |
| ------------------- | ----------------------------------------------------- |
| `left(error)`       | Create a fresh `Left<E>`                              |
| `right(value)`      | Create a `Right<A>`                                   |
| `isEither(value)`   | Narrow an unknown value to `Either<unknown, unknown>` |
| `isLeft(value)`     | Narrow to `Left`                                      |
| `isRight(value)`    | Narrow to `Right`                                     |
| `eitherTag(result)` | Get a display label for a result                      |

`eitherTag(right(42))` returns `'Right'`. For a `Left`, it returns
`String(error._tag)` when the error is a tagged object and `String(error)`
otherwise. A throwing label getter or string conversion falls back to `'Left'`. For exhaustive handling of tagged errors use
[`match(result, handlers)`](composition.md#match-every-outcome) from the root
or `/flow`. Provide `Right` and a handler per error tag. The return type is
the union of their results. Use [`satisfies FailureHandlers`](composition.md#share-the-failures-every-route-knows)
to check a reusable set of failure handlers. [Worked example](../README.md#handle-the-result)

The constructors, guards, label helper, and JSON envelope functions are also
available from `@big-time/yeet/result`. The Standard Schema adapters are
available from `@big-time/yeet/schema`. Both subpaths share the root entry's
constructors, including when imported directly in Node or Bun.

[`recover(outcome, handlers)`](composition.md#recover-selected-tags) handles
selected domain tags. Both the input and handlers may supply an `Either`
or a promise of one. Use `await` or `yield*` if either may be pending.
Available from the root and
`@big-time/yeet/flow`.

`InferA<T>` and `InferE<T>` accept an outcome or a promise of one. A promise
inside `Right` stays part of the inspected payload. [Async delegation](composition.md#when-a-success-contains-a-promise)
waits for that payload.

## Generator runners

| API                                                                                                    | Description                                                                                                        |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `either(fn)`                                                                                           | Short-circuiting sync or async generator runner                                                                    |
| `scoped([parent,] body)`                                                                               | Return an Either or [fork](concurrency.md#scoped-forks) synchronously or asynchronously, or use an async generator |
| [`deadline({ ms, signal? }, fn)`](concurrency.md#deadlines-and-retries)                                | Run a scope with a time budget and typed `Timeout`                                                                 |
| [`retry(fn, { attempts, on, attemptMs?, backoffMs?, signal? })`](concurrency.md#deadlines-and-retries) | Repeat selected failures in fresh scopes                                                                           |
| `validate(fn)`                                                                                         | Accumulate `yield* check(outcome)` failures in `ChecksFailed`                                                      |

The root and `@big-time/yeet/flow` export the same sequential `either(fn)`.
The sequential entry also exports `left`, `right`, `isEither`, `ensure`,
`capture`, `attempt`, `recover`, `match` and their supporting types.

The `either` callback takes no arguments. In a sequential or scoped generator,
return the success value and delegate any live outcome with `yield*`.
TypeScript rejects `return left(error)` and `return right(value)` at these
boundaries. Ordinary functions can still return outcomes directly.
Use `return { outcome }` to retain one as data. A plain object with a matching
`_tag` stays ordinary data. Use `fromJSON` to restore a serialized outcome.

After a short circuit, Yeet calls `return()` until the generator closes.
Successful `yield* right(value)` steps in a `finally` block finish normally.
If cleanup yields a failure, Yeet continues closing enclosing `finally`
blocks. A bare `yield` during closure also skips the rest of that block.
Resuming it with `next()` could restart a caller past the failed step.

When cleanup throws, rejects or yields another `Left`, `either` puts the primary error and the
additional errors in a `Suppressed` value inside `Rejected.cause`. A scoped
runner keeps the primary in `Suppressed.error` and wraps the additional
failures as `Rejected`. For typed cleanup errors, use
[`acquire` with a release callback](concurrency.md#return-a-failure-from-release).

Every generator runner captures uncaught exceptions as `Rejected`, including
bodies with no yields. For `either`, include `Rejected` in explicit error
unions and exhaustive switches. A local `try` block can still handle an
exception inside the body. A guard factory or `attempt` mapper that throws
produces a `Left<Rejected>` at the step itself.

`validate` appends defects to the errors already observed. A delegated
`check` resumes with the value or `undefined` so later checks can still run.
Ordinary checks infer `Either<ChecksFailed<E | Rejected>, A>`. If cleanup
fails, `Suppressed` carries the complete `ChecksFailed` report and the
incidents. Repeated checks preserve every slot and report each incident once.

Import `scoped` from the root for resources, child work and cancellation.
Its callback receives a `ScopeSignal` directly, as do `deadline` and `retry`.

## Synchronous outcome sequences

| API                                                                | Description                                                  |
| ------------------------------------------------------------------ | ------------------------------------------------------------ |
| [`firstOf(source)`](composition.md#ordered-fallback-with-firstof)  | Stop at the first success, retaining earlier failed releases |
| [`collect(source)`](composition.md#partition-a-batch-with-collect) | Partition into `{ failures, values }` in encounter order     |

Pass a synchronous iterable of outcomes or a zero-argument factory for one.
The consumers read items once. A generator publishes them with `yield` and
returns void. A lone `Either` is a step. Put it in an array to publish it.

Direct arrays are read by index. Other sources, including factories, open
an iterator. `firstOf` closes it on a win. Both consumers close it if an
item cannot be read. They repeat `return()` if a finalizer suspends,
ignoring cleanup yields. A throw during setup or `next()` ends iteration
as a producer defect. A throw during forced `return()` is a cleanup defect.
Yeet cannot distinguish a finalizer that throws inside `next()` from
another producer throw.

On exhaustion, `AllFailed` keeps errors in order. Failed cleanup wraps that
report in `Suppressed`. A win after earlier cleanup fails with `CleanupFailed`.

`Collected<T>` takes the settled input type, for example
`Collected<Either<Missing, User>>`. Each refusal keeps its position.
Producer defects add `Left<Rejected>`. A failed forced close also contributes
`Left<CleanupFailed<Rejected>>`. Read `failure.error` for reporting.

Arrays passed to `collect` use the batch path below. It also accepts
promises and thunks and continues observing later jobs after a defect.

## Concurrency

Delegate a reusable resource with `yield* description`. Each delegation
creates a fresh request. For a one-off factory use `yield* acquire(open, close)`.
The scope running the generator owns the resource. The same rule
applies to `yield* spawn(task)`. Import both functions from the package root.

Tasks passed to `fork`, `spawn`, the fork groups and `forkEach` can return
an outcome synchronously or asynchronously. They can also be async
generators. [Delegate steps in a child scope](concurrency.md#scoped-forks).
`all` and `signal.forkAll` accept tuples or [named inputs](concurrency.md#name-the-results).
For a tuple of tasks, `signal[mode](tasks)` also works when `mode` is a
union of `'forkAll'`, `'forkFirst'` and `'forkRace'`. Its success type
includes the joined tuple and the possible individual winners.

`all` and `collect` return synchronously when no input produces a promise.
That includes an empty array, even one typed as an array of promises.
Use `await` when the batch might resolve either way. A required promise that already exists guarantees an asynchronous result.
A thunk can throw before it starts a promise, leaving a synchronous result.

| API                                                    | Description                                                                                                             |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `resource(open)`                                       | Describe a disposable factory with automatic cleanup                                                                    |
| `resource(open, close)`, `resource(open, { release })` | Describe a lazy resource with void or typed cleanup                                                                     |
| `resource({ east, west })`, `resource([a, b])`         | [Open independent resources concurrently](concurrency.md#share-dependencies-across-parallel-acquisitions) in one scope  |
| `resource.first([a, b])`                               | [Keep the first successful resource](concurrency.md#keep-the-first-working-connection) and release the others           |
| `description.shared()`                                 | Share one in-flight acquisition, value and release per owning scope                                                     |
| `resource(function* () { … })`                         | [Compose dependent acquisitions](concurrency.md#compose-reusable-resources) and synchronous guards                      |
| `resource(async function* () { … })`                   | [Start scoped work during acquisition](concurrency.md#keep-the-owner-visible) and retain it with the owner              |
| `yield* acquire(open, close)`                          | [Open a resource and register cleanup](concurrency.md#scoped-resources) before delivering its value                     |
| `yield* description`                                   | Open in the current scope or reuse its shared instance                                                                  |
| `all(inputs)`                                          | Keep the first failure in input order and attach later cleanup failures                                                 |
| `collect(inputs)`                                      | Run independent inputs concurrently and partition all outcomes                                                          |
| `signal.fork(task)`                                    | Start a [child](concurrency.md#scoped-forks). Return the handle from a scope, delegate it or call `.join()`             |
| `yield* spawn(task)`                                   | Start a child, infer its errors at launch, and optionally read its outcome with `handle.join()`                         |
| `signal.forkAll(tasks)`                                | Run signal-aware child tasks and cancel siblings on first failure                                                       |
| `signal.forkFirst(tasks)`                              | Return the first child `Right` or `AllFailed` with an ordered error tuple                                               |
| `signal.forkRace(tasks)`                               | Return the first child outcome and abort losing tasks                                                                   |
| `signal.forkEach(...)`                                 | Lazily map bounded child work and yield outcomes in settlement order                                                    |
| `signal.broadcast(source, consumers, { maxLag })`      | Share one bounded input across named consumers. [Example](concurrency.md#broadcast-one-source-to-named-consumers)       |
| `signal.select(sources)`                               | Consume a fair async iterable of correlated `[source, item]` tuples. [Example](concurrency.md#the-reviewer-gets-a-turn) |

## Guards and async helpers

| API                               | Description                                                                                                |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `ensure(condition, onFail)`       | Return `Right<void>` or `Left(onFail())`                                                                   |
| `ensure(value, guard, onFail)`    | Return the value narrowed by the guard or call `onFail(value)`. Callback throws become `Rejected`.         |
| `yield* attempt(work, onReject?)` | Await a thunk or existing promise and short-circuit with `Rejected` or a mapped error                      |
| `capture(work, onReject?)`        | Inspect a settled outcome by identity, or start a thunk or observe a promise. Use `right(value)` for data. |
| `aborted(reason)`                 | Create an `Aborted` error payload                                                                          |
| `rejected(cause)`                 | Create a `Rejected` error payload                                                                          |
| `siblingSettled`                  | Compare with `signal.reason` after a sibling wins                                                          |
| `forkEachStopped`                 | Compare with `signal.reason` after early loop exit                                                         |
| `cleanupFailed(failures)`         | Wrap a nonempty list of causes when cleanup alone failed                                                   |
| `suppressed(error, failures)`     | Create a `Suppressed` cleanup-failure payload                                                              |

A [type guard](composition.md#narrow-a-value-with-a-guard) narrows the returned
value. A boolean predicate preserves its type. In an async generator,
[`attempt(pending)`](composition.md#map-a-rejection-with-attempt) observes
one promise immediately. Each delegation of `attempt(() => read())` starts
a new read. Use the thunk inside a retry loop.

## Serialization and schemas

Import [`parse(schema, input)`](composition.md#parse-with-an-existing-schema)
and `InvalidInput` from `@big-time/yeet/schema`. The result is a
`DelegablePromise<Either<InvalidInput | Rejected, Output>>` with the schema's
inferred output. Delegate that same promise with `yield* parse(schema, input)`
in an async generator. All schema constructors and their types live on `/schema`.
Import serialized payload types, `fromJSON` and `isSerializedEither` from `/result`.

| API                                | Description                                           |
| ---------------------------------- | ----------------------------------------------------- |
| `fromJSON(value)`                  | Hydrate trusted serialized JSON into `Left` / `Right` |
| `isSerializedEither(value)`        | Detect yeet's strict JSON envelope                    |
| `serializedEitherSchema(options?)` | Standard Schema validator for serialized JSON         |
| `eitherSchema(options?)`           | Standard Schema validator that hydrates to `Either`   |
| `exitErrorSchema(options?)`        | Standard Schema validator for scoped Exit errors      |
| `serializedExitSchema(options?)`   | Standard Schema validator for serialized `Exit` JSON  |
| `exitSchema(options?)`             | Standard Schema validator that hydrates to `Exit`     |

## Streams and bytes

Import these from `@big-time/yeet/stream`.

| API                             | Description                                                                                         |
| ------------------------------- | --------------------------------------------------------------------------------------------------- |
| `bytes(source, options?)`       | Read a bounded byte source into `Uint8Array`                                                        |
| `text(source, options?)`        | Read and UTF-8 decode a byte source                                                                 |
| `json(source, options?)`        | Read, decode, and `JSON.parse` a byte source                                                        |
| `chunks(source, options?)`      | Yield byte chunks as `Either` values                                                                |
| `consume(source, options)`      | Drain raw or `Either` streams with a callback or [generator](streams.md#delegate-work-for-each-row) |
| `collectText(source, options?)` | Drain text deltas and join once                                                                     |
| `lines(source, options?)`       | Yield UTF-8 lines as `Either` values                                                                |
| `ndjson(source, options?)`      | Yield parsed NDJSON records as `Either` values                                                      |
| `sse(source, options?)`         | Yield server-sent events as `Either` values                                                         |

## Diagnostics

Import these helpers from `@big-time/yeet/diagnostics`.
[Read a trace](diagnostics.md) for a complete example.

| API                                                         | Use                                                               |
| ----------------------------------------------------------- | ----------------------------------------------------------------- |
| [`inspectFailure(error)`](diagnostics.md#inspect-a-failure) | Summarize primary and cleanup tags for storage.                   |
| `createTrace({ signal, capacity, onEvent }?)`               | Create a recorder. Pass `trace.signal` as the parent of the work. |
| `named(label, callback)`                                    | Label a callback without changing its call signature.             |
| `trace.pending()`                                           | Inspect open operations, elapsed time and stream state.           |
| `trace.snapshot()`                                          | Copy retained events, pending work and the dropped event count.   |
| `formatTrace(snapshot)`                                     | Render a chronological timeline.                                  |
| `explain(snapshot)`                                         | Get a summary and per-root causes, cancellations and releases.    |

## Testing

Import from `@big-time/yeet/testing` on Node or Bun. The three runners return
promises of `Either`. Pass a failure to `formatFailure` for a string. [Find and replay a race](testing.md#find-and-replay-a-race).

| API                                                                                                 | Description                                                                                                              |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `schedule(scenario, { replay?, trace?, limit? }?)`                                                  | Run once and return the outcome, decisions and timeline. Enable tracing for a snapshot and populated timeline.           |
| `checkSchedules(scenario, check, { maxRuns?, limit? }?)`                                            | Explore gates, virtual timers and dependency answers until the first violation, scheduler failure or exhaustive success. |
| [`compareSchedules(before, after, options?)`](testing.md#compare-two-programs-on-the-same-schedule) | Replay each reference path and report the first changed field or replay error.                                           |
| [`formatFailure(error)`](testing.md#read-a-counterexample)                                          | Print a failure summary with the first difference and any passing alternative.                                           |

Scenario controls include `signal`, `abort`, `gate`, `sleep`, `now` and `choose`.
Use `choose(first, ...others)` for positional answers. Use
[`choose.at(site, answers)`](testing.md#which-printer-jammed) to replay by
site, read number and answer name. The first key is the default.
Pass a violation as `replay` to restore its input and decisions.
[Race a retry against a deadline](testing.md#race-a-retry-against-a-deadline).

With `seed`, `checkSchedules` and `compareSchedules` sample reproducible
schedules. Add `generate`
and `smaller` for generated inputs, and `shrink: true` to minimize a violation.
`maxShrinks` bounds additional attempts. [Shrink and replay](testing.md#shrink-a-failing-schedule).

## Bundle size

With Bun 1.5.0, a minified browser bundle re-exporting only `either` from
the root took 1,142 bytes gzipped. The same measurement for `scoped` was
8,650 bytes. To compare imports in your own project, put one
re-export in `entry.mjs` and measure the bundled consumer:

```js
export { either } from '@big-time/yeet'
```

```sh
bun build entry.mjs --minify --target=browser --format=esm | gzip -9nc | wc -c
```
