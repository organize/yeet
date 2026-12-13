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

## Diagnostics and research

- [ ] Trace scope lifetimes, child outcomes, cancellation and resource release.
      Measure disabled overhead. Render a timeline that identifies pending work.
- [ ] Benchmark cancellation latency, bursty child launches, slow consumers,
      tail latency and retained heap on Node and Bun. Extend async lowering only
      with differential tests against the runtime.
- [ ] Build on schedule replay to explore interleavings deterministically,
      shrink a failing schedule and replay it in the timeline.
