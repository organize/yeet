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

## Research

- [ ] Extend async lowering only with differential tests against the runtime.

- [ ] Build on schedule replay to explore interleavings deterministically,
      shrink a failing schedule and replay it in the timeline.
