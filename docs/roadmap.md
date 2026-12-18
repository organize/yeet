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
      and disabled. Follow a blocked release in [Nightmare VIII](nightmare-viii.md).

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

## Research

- [ ] Match runtime cancellation timing during generator unwinding and
      caller resumption before considering async lowering by default.
