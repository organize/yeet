# Yeet roadmap

[Documentation](README.md) · [Concurrency](concurrency.md) · [Testing](testing.md)

Keep the runtime dependency-free and the optimizer optional. A change to a
public contract should come with an example, an inference check and a test
of the failure path. For shipped changes see the [release notes](https://github.com/organize/yeet/releases).

## [0.11 — See what happened and reproduce it](releases/v0.11.0.md)

### Diagnostics

- [x] [Trace](diagnostics.md) scoped work, cancellation, retries, acquisition
      and release. Follow causes, inspect live queues and export bounded history.
- [x] [Benchmark](benchmarks.md#diagnostics-under-load) latency, allocation
      and retained heap on Node and Bun.
- [x] [Compare 414 schedules](testing.md#concurrency) with tracing enabled
      and disabled. Follow a blocked release in [the election recount](nightmare-election.md).

### Scheduling and replay

- [x] [Check and replay schedules](testing.md#find-and-replay-a-race) through
      `@big-time/yeet/testing`, with inferred invariant failures and bounded search.
- [x] Explore worker and broadcast shutdowns. Shrink worker plans internally
      and [replay decisions](testing.md#replay-a-worker-schedule) alongside trace events.
- [x] [Sweep cancellation](testing.md#cancel-at-each-dependency-boundary)
      and preserve release failures when a group join is interrupted.

### Resources and optimization

- [x] Infer [returned release failures](concurrency.md#return-a-failure-from-release)
      through acquisition, cleanup, diagnostics and exit decoding. Keep void
      callbacks on the native disposal path.
- [x] Keep async generators on the runtime by default. Compare queued
      cancellation, effects, identity and outcomes with [experimental lowering](optimizer.md#async-steps).
- [x] [Measure wrapped attempts](benchmarks.md#wrapped-async-attempts) and
      remove the extra suspension in experimental lowering.

## [0.12 — The Museum of Unique Objects](releases/v0.12.0.md)

### P0

- [x] [Share dependencies across parallel acquisitions](concurrency.md#share-dependencies-across-parallel-acquisitions).
      Check cycles, late successes, typed cleanup and retry isolation.
      Replay duplicate ticket sales in [the museum](nightmare-museum.md).

- [x] [Compose reusable resources](concurrency.md#compose-reusable-resources).
      Infer acquisition and release failures, check partial acquisition and
      cancellation, and [compare direct and delegated acquisition](benchmarks.md#resource-composition).
- [x] [Shrink failing schedules](testing.md#shrink-a-failing-schedule).
      Support seeded inputs, preserve the invariant and retain both replays.
- [x] [Check async lowering](optimizer.md#async-steps) through cancellation,
      iterator unwinding, disposal and caller resumption. Keep it opt-in
      given the [promise counts](benchmarks.md#wrapped-async-attempts) and
      the limits of static operand analysis.

### P1

- [x] [Delegate async outcomes](composition.md#delegate-or-inspect)
      directly or await the same native promise. Check cancellation timing,
      optimizer parity and [allocation cost](benchmarks.md#delegating-parse).
- [x] [Join named inputs](concurrency.md#name-the-results) with `all` and
      `forkAll`. Infer each result and label traced children by key.
      Keep `collect` focused on ordered array partitions.
- [x] [Match every outcome](composition.md#match-every-outcome) after optional
      recovery. Infer handler arguments and the union of their results.

### P2

- [x] [Recover pending outcomes](composition.md#recover-selected-tags) with
      synchronous or asynchronous handlers.
- [x] [Describe disposable factories](concurrency.md#compose-reusable-resources)
      with automatic scoped cleanup.
- [x] [Separate delegated steps from item sequences](composition.md#delegate-or-inspect)
      in TypeScript without runtime markers.
- [x] [Partition independent inputs](composition.md#independent-inputs-with-all-and-collect)
      with `collect(inputs)`. Replace `collectAll(inputs)` with this spelling.
      The generator form still produces outcomes sequentially.
