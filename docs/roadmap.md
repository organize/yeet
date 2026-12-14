# Yeet roadmap

[Documentation](README.md) · [Concurrency](concurrency.md) · [Testing](testing.md)

Before 1.0, change public contracts whenever a better design earns its place.
Migrate examples and tests with each change. Keep the runtime dependency-free
and the optimizer optional. Version targets below are planning milestones.

## 0.8 — Make the failure type trustworthy

- [x] Separate sequential `either` from async `scoped`. Even a scope that
      only uses `for await` must expose rejection, cancellation and cleanup
      failures. Test both the inferred type and a throwing input.
- [x] Make `spawn` the fail-fast launch. Keep eager fork and group outcomes
      local until propagated. Nightmare VI loses a lease while the parent is
      busy and preserves a failed rollback alongside the typed lease error.
- [x] Preserve literal tags in `left`. Test narrowing, readonly inference
      and explicit generic arguments. Remove redundant assertions in examples.
- [x] Ship [`yield* attempt(thunk, onReject?)`](composition.md#map-a-rejection-with-attempt).
      Check sync throws, rejections, mapper inference and optimizer parity.
      [Compare overhead](benchmarks.md#async-attempt) with `yield* await raise(thunk)`.
- [x] [Measure TypeScript check time and instantiations](benchmarks.md#consumer-type-checking)
      on growing error unions. Archive raw samples in CI before setting thresholds.
- [x] Combine `spawn` domain errors before adding the scope failure types.
      Test a second launch after cancellation and narrow both potential primary
      errors inside `Suppressed`.
- [x] [Fuse direct attempts and inline raise thunks](optimizer.md#async-steps).
      Test argument order, mapper exceptions, shadowed names and cleanup.
      [Measure successful and rejected flows](benchmarks.md#optimizing-two-attempts).

## 0.9 — Recover and bound work

- [x] [Capture defects in generator runners](reference.md#generator-runners).
      Include `Rejected` in the inferred error type. Preserve prior failures
      during cleanup and test the optimizer against the runtime.
- [x] [Model deadlines and retry lifetimes](testing.md#concurrency).
      Replay cancellation, expiry and completion in every order. Generate
      invalid budgets, retry plans and throwing recovery handlers.

- [x] [Recover selected domain tags](composition.md#recover-selected-tags).
      Narrow each handler's input, subtract handled errors and add handler
      failures. Preserve unexpected defects, cancellation and suppressed cleanup errors.
- [x] [Add scoped deadlines](concurrency.md#deadlines-and-retries). Distinguish
      timeout from parent cancellation, cancel at expiry and join cleanup.
      Test simultaneous completion and expiry with a controlled clock.
- [x] [Retry selected failures in fresh scopes](../examples/receipt-recovery.mts).
      Release each attempt before the next. Test cancellation during backoff
      and a failing release when the outer deadline expires.
- [x] [Measure recovery, deadlines and retries](benchmarks.md#recovery-deadlines-and-retries)
      on Node and Bun. Check optimized recovery against the runtime and
      count promises on the combined deadline and retry path.

## 0.10 — Make the pieces fit

The examples below use the 0.10 API.
Start with the call sites in [the ferry](nightmare-vii.md) and
[the print queue](nightmare-vi.md). Keep a change if it makes both the
happy path and the failure policy easier to read. Remove superseded
spellings in the same change.

### 1. Give each failure operation one job

| Intent                        | Spelling                                     |
| ----------------------------- | -------------------------------------------- |
| Report a domain failure       | `return left(error)`                         |
| Inspect fallible work locally | `const result = await capture(() => read())` |
| Propagate fallible work       | `const row = yield* attempt(() => read())`   |
| Handle selected failures      | `yield* recover(result, handlers)`           |

- [x] Retire the overloaded `raise` and the injected callable. Promote
      `raise.capture` to `capture`. Keep synchronous inspection synchronous.
      Document the migration for eager promises, functions used as error
      values and callers that depend on nested outcomes.
- [x] Use the same unwrapping rule for `capture`, `attempt` and
      generator returns. Preserve a Yeet outcome, wrap an ordinary value
      once, and use `right(outcome)` for intentional nesting. In 0.9,
      returning a `Left` propagated it while returning a `Right` wrapped it.
      Test genuine outcomes, plain tagged data, thenables, mapper defects
      and object identity before choosing the runtime check.

The ferry's bank can both lose a connection and return a domain failure.
In 0.9 the clerk delegated twice, once for each failure channel. Now one
step keeps both in the inferred error union.

```ts
const refund = await either(async function* () {
  return yield* attempt(() => requestRefund(shift, ticket), classifyCableFault)
})
// refund: Either<DisputedFare | ReceiptLost | Rejected, Ticket>
```

Only a throw or rejection goes to `classifyCableFault`. A returned
`DisputedFare` must reach the caller unchanged. A retry policy for
`ReceiptLost` must never retry that dispute.

### 2. Let a worker use its own scope

- [x] Start with `forkEach`. Let a generator worker delegate directly to
      the scope the runtime already creates for each item. Remove the
      `async (row, child) => scoped(child, async function* …)` wrapper.
      Keep ordinary tasks returning an `Either` cheap.

```ts
const jobs = signal.forkEach(
  rows,
  { concurrency: 3 },
  async function* (row, worker) {
    // worker: ScopeSignal
    const ticket = yield* row // ticket: Ticket
    const connection = yield* worker.acquire(open, close)
    return yield* attempt(() => connection.credit(ticket))
  },
)
```

- [x] Check inference for yielded and returned errors, including a failed
      `spawn`. Cancel a worker during acquisition and verify release happens
      once, before completion is observable. Compare the order of suppressed
      errors with the nested version. Keep explicit `scoped` for callers
      that need a separate lifetime.
- [x] Use the same worker contract in `fork`, `spawn` and the fork groups.
      Reuse one implementation if it preserves tuple inference and keeps
      ordinary callbacks easy to type. Keep the distinction between local
      failure in `fork` and parent interruption in `spawn`.

### 3. Compose outcomes and accept existing schemas

Keep field rules, coercion and paths in the caller's Standard Schema.
Yeet produces schemas for serialized outcomes and accepts consumer schemas
through [`parse`](composition.md#parse-with-an-existing-schema).

- [x] Accept unknown input and infer transformed output from Standard Schema
      v1 in `/schema`. Preserve the original issues and distinguish
      `InvalidInput` from a validator defect.
- [x] Verify that the ferry can successfully decode a failed shift and
      identify a forged repair description by its full path.
- [x] Retire the experimental record overload. Keep `validate(generator)`
      for accumulating domain failures. Leave field rules and coercions to
      the caller's schema library.
- [x] [Compare](composition.md#choose-how-the-work-runs) `all`, `collectAll`, `collect`, `firstOf` and the fork groups by
      input shape, start order, short-circuiting, cancellation and result.
      Keep the distinct start, cancellation and result policies visible.

### 4. Simplify the public surface

- [x] Give `scoped`, `deadline` and `retry` the same direct `ScopeSignal`
      argument as child tasks. Remove `ScopeContext`.
- [x] Move schema exports to `/schema` and serialized types to `/result`.
      Keep inference helpers for tasks and collections internal. Check the
      [public entry points](../src/public-api.test.ts) and document the
      [migration](../README.md#upgrading-from-09).
- [x] Normalize nested task failures before adding the owning scope's exit
      envelope. Check mixed tuples, explicit task annotations and the
      primary domain error after a failed release.

### 5. Reuse existing promises and type guards

- [x] Let `attempt(pending)` observe a promise immediately and share the
      settled step. Keep thunks lazy and repeatable. Test direct and saved
      steps against optimized code.
- [x] Narrow delegated values with `ensure(value, guard, onFail)`. Preserve
      callback order, capture defects and keep the two-argument form.

### Release checks

- [x] Migrate the quick start, receipt recovery and Nightmares II, VI and VII.
      Compare callback nesting, inferred types and exhaustive switches.
- [x] Measure bundle size and compiler instantiations with consumer fixtures.
      Keep `/flow` independent of the scope runtime.
- [x] Replay all seven Nightmares on Node and Bun. Compare optimized
      sequential flows with the interpreter and publish migration guidance.
- [x] Separate task execution, scope teardown and sequential combinators.
      [Measure worker costs](benchmarks.md#scoped-workers) across both runtimes.
- [x] [Profile runtime allocations](benchmarks.md#scope-and-schema-allocation-costs)
      for scopes, fork groups, resource acquisition, attempts and schema
      decoding. Check signal retention separately from allocation rates.
- [x] Check editor hovers for flows, groups and deadlines. Keep a captured
      branch precise and expose narrowing guards and inference types on `/flow`.
- [x] [Explain skipped optimizer calls](optimizer.md#why-a-call-stayed-on-the-runtime)
      without changing generated programs.
- [x] [Test the packed exports](testing.md#packed-consumers) in isolated
      Node and Bun projects. Prepare [release notes](releases/v0.10.0.md)
      and [migration guidance](../README.md#upgrading-from-09).
- [x] Make `firstOf` a search over yielded candidates. Verify an empty
      search, a successful `undefined` and optimizer parity. Check one-sided
      validation, serialized outcomes and stream inputs.
- [x] [Compile and run the documentation](testing.md#executable-documentation)
      on both runtimes, including inferred types and negative assertions.
- [x] [Probe defect boundaries](testing.md#defect-boundaries) with throwing
      accessors, hostile thenables, cancellation and nested cleanup failures.

## Diagnostics and research

- [x] [Fuse the ferry's credit recovery](optimizer.md#recovering-a-payment).
      Compare static dispatch and single-use producer inlining against
      generator lowering alone on [both runtimes](benchmarks.md#ferry-credit-recovery).
      Check identity, getter traces, failure boundaries and randomized
      payment histories against the interpreter.

- [ ] Trace scope lifetimes, child outcomes, cancellation and resource release.
      Measure disabled overhead. Render a timeline that identifies pending work.
- [ ] Benchmark cancellation latency, bursty child launches, slow consumers,
      tail latency and retained heap on Node and Bun. Extend async lowering only
      with differential tests against the runtime.
- [ ] Build on schedule replay to explore interleavings deterministically,
      shrink a failing schedule and replay it in the timeline.
