# Yeet roadmap

[Documentation](README.md) · [Concurrency](concurrency.md) · [Testing](testing.md)

Keep the runtime dependency-free and the optimizer optional. A change to a
public contract should come with an example, an inference check and a test
of the failure path. For shipped changes see the [release notes](https://github.com/organize/yeet/releases).

## 0.11 — See what happened

### P0

- [x] [Trace](diagnostics.md) lifetimes, child outcomes, retries, cancellation,
      acquisition and release. Link causes and ownership, render pending work
      and export JSON snapshots. [Measure disabled overhead](benchmarks.md#disabled-diagnostics).

### P1

- [x] [Benchmark](benchmarks.md#diagnostics-under-load) burst launches,
      cancellation, slow consumers, tail latency and retained heap on both
      runtimes. Reduce recorder allocation and measure the resulting costs.
- [x] [Compare 414 schedules](testing.md#concurrency) with tracing enabled
      and disabled. Check cancellation, side effects and a blocked release
      in [Nightmare VIII](nightmare-viii.md).

## 0.12 — Reproduce a race

### P0

- [x] Keep async generators on the runtime by default. Test queued
      cancellation against the interpreter and [experimental lowering](optimizer.md#async-steps).
- [x] Enumerate enabled gates in worker and broadcast shutdowns. Shrink
      failing worker plans and choices while retaining the same invariant.
- [x] [Replay a saved schedule](testing.md#replay-a-worker-schedule) with
      timeline decisions and report the first divergent enabled set.
- [x] [Check and replay schedules](testing.md#find-and-replay-a-race) through
      `@big-time/yeet/testing`, with inferred invariant failures and bounded search.

### P1

- [x] Infer [returned release failures](concurrency.md#return-a-failure-from-release)
      through acquisition, cleanup, diagnostics and exit decoding.
- [x] Generate async attempt sequences and compare cancellation, identity,
      effects and outcomes with the interpreter.
- [x] [Measure wrapped attempts](benchmarks.md#wrapped-async-attempts) and
      remove the extra suspension in experimental lowering.

## Research

- [ ] Check remaining async suspension points, including generator unwinding,
      before enabling async lowering by default.
