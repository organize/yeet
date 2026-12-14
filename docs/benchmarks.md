[← README](../README.md) · [Documentation](./README.md)

# Benchmarks

For 0.11, see [diagnostics under load](#diagnostics-under-load) and
[disabled overhead](#disabled-diagnostics). For 0.10, start with [scope allocation and throughput](#scope-and-schema-allocation-costs)
or [credit recovery](#ferry-credit-recovery). The [cross-library comparison](#throughput)
uses a separate set of batched fixtures. Its rates have different units.

The overhead suite runs equivalent fixtures as plain JavaScript with
`try`/`throw`/`catch`, with the installed `better-result`, through yeet's normal
generator runtime, and through source transformed by yeet's unplugin. Stream
rows compare a small manual NDJSON parser with yeet's full stream helper before
and after lowering.

## Live inspection

The last section of `bun run bench:diagnostics` polls a single open root
after its workers finish. Times below are medians of 101 reads after 20
warmups in a local run. The two columns per runtime compare `pending()`
with `snapshot().pending`, in microseconds. The latter copies history.

| Workers | Events retained | Node 26.8.1 pending / snapshot | Bun 1.4.5 pending / snapshot |
| ------: | --------------: | -----------------------------: | ---------------------------: |
|     100 |             301 |                    0.29 / 0.33 |                  0.38 / 0.42 |
|  10,000 |          30,001 |                   0.25 / 17.00 |                  0.13 / 8.67 |
|  50,000 |         150,001 |                   0.25 / 91.29 |                 0.13 / 41.25 |
|  50,000 |           1,024 |                    0.21 / 0.71 |                  0.08 / 1.00 |
|  50,000 |               0 |                    0.21 / 0.25 |                  0.08 / 0.13 |

Sub-microsecond readings approach the timer resolution. The useful distinction
is how the cost scales with history. See [controlling history](diagnostics.md#controlling-history)
for capacity settings. The tables below describe the earlier recorder pass
before bounded history and stream inspection. The minified browser bundle for
`scoped` measured 6,286 bytes gzipped after stream inspection and 6,363 bytes
after adding task labels and preserving causal links across cleanup.

## Diagnostics under load

Run `bun run bench:diagnostics` for both runtimes. The
[fixture](../bench/diagnostics.mts) checks results and drains each trace.
Each row reports microseconds at p50, p95 and p99. The figures are medians
of three process runs with 100 warmups and 1,000 measured jobs per case.
P0 is the first 0.11 recorder. The revised recorder shares operation methods
and constructs indexed worker events at their final size. Both produce the
same event fields. The off column uses the revised runtime without a recorder.

| Runtime     | Workload      |             Off |         P0 traced |  Revised traced |
| ----------- | ------------- | --------------: | ----------------: | --------------: |
| Node 26.8.1 | Burst         |   34 / 88 / 200 |  83 / 190 / 1,648 |  59 / 112 / 176 |
| Node        | Slow consumer | 240 / 281 / 318 | 290 / 336 / 1,311 | 263 / 294 / 376 |
| Node        | Cancel        |   25 / 47 / 114 |     57 / 93 / 390 |   50 / 82 / 210 |
| Bun 1.4.5   | Burst         |   28 / 46 / 306 |     65 / 96 / 435 |   46 / 65 / 362 |
| Bun         | Slow consumer |   45 / 66 / 291 |    80 / 108 / 387 |   60 / 78 / 350 |
| Bun         | Cancel        |    22 / 42 / 60 |     56 / 91 / 400 |   42 / 70 / 332 |

- **Burst** launches 64 immediate children with `forkAll` and joins them.
- **Slow consumer** drains 64 items with eight workers. The reader pauses
  one event-loop turn after every four results and checks the backlog bound.
- **Cancel** times the parent abort through joined shutdown of 64 waiting
  forks, excluding launch. All 64 abort listeners must run.

Burst and slow consumer include recorder creation. Latency excludes snapshot
inspection and formatting. These are local samples, especially sensitive to GC
at p99. Even with tracing off, Node burst p99 moved from 150 to 200 µs across
the two sets of runs with identical untraced code.

### Allocation and retention

Cumulative Node allocation in bytes per job includes setup, assertions and
the final snapshot. The cancellation row includes launch here. Bun does not
report the equivalent V8 counter.

| Workload      |     Off | P0 traced | Revised traced |
| ------------- | ------: | --------: | -------------: |
| Burst         | 169,810 |   352,846 |        231,743 |
| Slow consumer | 264,632 |   438,322 |        311,896 |
| Cancel        | 290,039 |   532,187 |        410,090 |

A separate pass holds 256 completed burst recordings (49,920 events), forces
GC, then drops the recordings and collects again. Median extra heap while held
fell from 6.50 to 5.53 MB on Node and from 5.60 to 4.65 MB on Bun. After
dropping the recordings, heap was within 0.3 MB of baseline on both. Of 256
weakly sampled root signals, the median still live while holding the revised
recordings was zero on Node and one on Bun. GC timing varies. These measurements
do not establish a bound for an indefinitely running trace. Use a new recorder
per bounded job.

## Disabled diagnostics

How much does a program pay when it never creates a trace? These are
medians of three alternating runs of the [allocation fixture](../bench/allocations.mts),
each in a fresh process. The left number is 0.10.0 (`d9171f8`), the right
number is the first 0.11 recorder with tracing off. Run each case separately
with `node bench/allocations.mts group` or `bun bench/allocations.mts group`.

| Case                     | Node 26.8.1 ns | Node allocated bytes |  Bun 1.4.5 ns |
| ------------------------ | -------------: | -------------------: | ------------: |
| `scope`                  |      394 → 397 |        2,051 → 2,061 |     286 → 288 |
| `group` (four children)  |  2,405 → 2,418 |      13,799 → 13,887 | 2,455 → 2,468 |
| `lease`                  |      821 → 859 |        4,516 → 4,517 |     504 → 511 |
| `retry` (three attempts) |  1,227 → 1,222 |        6,734 → 6,832 |     903 → 858 |
| `worker` (per item)      |      701 → 745 |        3,882 → 3,808 |     663 → 651 |

The largest median slowdown here was about 6% per worker on Node. Individual
runs overlap, so treat small differences as noise. No events, clocks or
observer callbacks run without a trace. That version stored a second copy of
the trace context on each scope. A [browser bundle](reference.md)
of `scoped` grew from 5,865 to 6,119 bytes gzipped. The recorder and renderer
stay outside that bundle.

### After task labels and causal reports

The next pass compares `f34c47c` with the revised scope implementation.
Both support labels and causal reports. Each cell shows the median of five
fresh processes per version, alternating which version ran first. Tracing
was off throughout this table.

| Case                     | Node 26.8.1 ns | Node allocated bytes |  Bun 1.4.5 ns |
| ------------------------ | -------------: | -------------------: | ------------: |
| `scope`                  |      404 → 413 |        2,087 → 1,912 |     290 → 319 |
| `group` (four children)  |  2,425 → 2,583 |      13,697 → 12,161 | 2,379 → 2,374 |
| `lease`                  |      818 → 823 |        4,562 → 4,372 |     526 → 518 |
| `retry` (three attempts) |  1,224 → 1,227 |        6,850 → 6,235 |     857 → 908 |
| `worker` (per item)      |      709 → 751 |        3,900 → 3,585 |     628 → 617 |

Scopes now read the trace from their signal and create step and reader
callbacks on first use. Node allocated 4–11% fewer bytes across these cases.
Timing was mixed. The four-child group took 7% longer on Node and an empty
scope took 10% longer on Bun. In a separate single run of the 64-child burst,
Node allocation fell from 166,092 to 146,071 bytes with tracing off and
from 234,445 to 218,459 with tracing on. The gzipped browser bundle for
`scoped` went from 6,363 to 6,354 bytes.

## Scope and schema allocation costs

These measurements compare the 0.10 working tree immediately before
and after the runtime performance pass. Both include the credit optimizer
and direct signal callbacks. The baseline already awaits worker results
directly. The [allocation fixture](../bench/allocations.mts) checks the
outcome of each batch. Run the same command with a case name such as
`group` to profile just that case.

```sh
node bench/allocations.mts
bun bench/allocations.mts
node --expose-gc bench/allocations.mts retained
```

The table shows median results across three runs, alternating which
version ran first. Each run takes seven samples of 4,096 operations after
three warmups. Node 26.8.1 reports cumulative V8 allocation, including
objects collected during a sample. The byte counts exclude native
allocations. Bun 1.4.5 contributes timing only. Lower is better.

| Operation                       | V8 bytes per operation |       Node ns |        Bun ns |
| ------------------------------- | ---------------------: | ------------: | ------------: |
| Empty scope                     |          4,263 → 2,073 |     850 → 415 |     521 → 311 |
| Three attempts returning Busy   |         13,359 → 6,712 | 2,626 → 1,260 |   1,534 → 921 |
| Acquire a promised resource     |          6,806 → 4,481 |   1,328 → 870 |     849 → 563 |
| Four ordinary forkAll children  |        25,212 → 13,609 | 4,791 → 2,805 | 5,169 → 2,546 |
| Lazy attempt                    |          2,855 → 2,745 |     534 → 682 |     300 → 271 |
| Already-started attempt         |          2,716 → 2,590 |     544 → 669 |     342 → 277 |
| Parse a successful exit         |              818 → 611 |       94 → 87 |       82 → 56 |
| Parse eight suppressed failures |          3,425 → 2,603 |     375 → 305 |     662 → 283 |
| One bounded worker              |          6,017 → 3,782 |   1,087 → 812 |   1,172 → 712 |

The scope shares its bookkeeping methods and binds signal operations
on first access. A four-child group creates five scopes. Its successful
children no longer start an async cleanup callback apiece. The schema
fixture decodes a live outcome from a serialized envelope. A synchronous
result skips an extra await, and cleanup validation collects issues in
one pass.

The Node attempt timings were sensitive to fixture order. Both rows
slowed down in the full run above. Running `attempt` and `pending`
individually in five fresh processes per version gave medians of
651 → 598 ns and 589 → 575 ns respectively. The cursor saves a closure
per delegation, but these timings do not establish a consistent speedup.

The separate retention check samples one in 100 signals while opening
80,000 scopes, each with a child task. After yielding to the event loop
and requesting collection twice per batch, no sampled signal remained
live on Node. Collection timing depends on the engine.

### Scope and broadcast throughput

The [bounds](../bench/core.mts) and [broadcast](../bench/broadcast.mts)
fixtures count operations or source items per second. Higher is better.
Short runs vary with scheduling and garbage collection.

| Case                                       | Node before → after | Bun before → after |
| ------------------------------------------ | ------------------: | -----------------: |
| Empty scope                                |       1.22M → 1.94M |      1.75M → 3.44M |
| Deadline                                   |       1.04M → 1.60M |      1.79M → 2.94M |
| Deadline with resource                     |       0.68M → 0.99M |      1.24M → 1.69M |
| Three attempts with resources and deadline |       0.16M → 0.23M |      0.25M → 0.28M |
| One broadcast reader, lag 1                |       2.61M → 3.03M |      5.96M → 5.64M |
| Four broadcast readers, lag 2              |       2.48M → 2.63M |      4.32M → 4.31M |
| Four readers, one stalled                  |       2.41M → 2.60M |      4.29M → 4.21M |

Broadcast now counts full queues instead of scanning all consumers
before each pull. The Bun results varied. Three isolated reruns per
version gave 5.86M → 6.89M items/s for one reader and 4.28M → 4.07M
with a stalled reader. Both runtimes verified the checksum across
32 million deliveries with `bench/broadcast.mts --stress`.

## Ferry credit recovery

The [credit fixture](../bench/recovery.mts) cycles through an exact duplicate,
a disputed fare and a new credit. It compares all three outcomes with the
interpreter and checks the total after every sample. Each stage uses the
same requests. A local alias hides either `recover` or `issueCredit` from
the optimizer to isolate the effect of [each pass](optimizer.md#recovering-a-payment).

```sh
node bench/recovery.mts
bun bench/recovery.mts
```

Local median nanoseconds per credit over 15 samples of 60,000 credits,
after four warmups. Lower is faster.

| Stage                      | Node 26.8.1 | Bun 1.4.5 |
| -------------------------- | ----------: | --------: |
| Interpreter                |       283.3 |      97.0 |
| Generator lowering only    |        33.1 |      28.2 |
| Add static dispatch        |        25.6 |      26.8 |
| Inline the credit producer |        22.0 |      23.4 |

Generator lowering accounts for most of the gain. Compared with that
baseline, the two recovery passes together reduced time per credit by
34% on Node and 17% on Bun in this run. This measures the synchronous
bank operation in isolation. The complete ferry also pays for streaming,
scheduling, cancellation and cleanup.

## Scoped workers

[The worker fixture](../bench/workers.mts) drains 2,048 numbers through
`forkEach` with concurrency eight. Each callback adds one. The generator
delegates to a `Right` and the nested variant runs that same generator in
an additional child scope. The consumer checks the sum on every pass.

```sh
node bench/workers.mts
bun bench/workers.mts
node bench/workers.mts --promises
```

Local medians in microseconds per item, after four warmups and 15 timed
passes. Promise counts cover the full drain in a separate Node process.

| Worker       | Node 26.8.1 | Bun 1.4.5 | Node promises |
| ------------ | ----------: | --------: | ------------: |
| Ordinary     |        0.73 |      0.73 |        26,629 |
| Generator    |        0.93 |      1.08 |        47,112 |
| Nested scope |        1.71 |      1.78 |        45,064 |

The nested case initialized 49,170 promises at `1e4c91f`. Awaiting the
callback result directly saves two promises per item when it returns a
native promise. The iterator now skips redundant refill requests and
returns a waiting consumer's promise directly. Use an ordinary callback
for a single outcome and a generator when a worker needs delegated steps.
An extra scope makes sense when resources need a separate lifetime.

## Recovery, deadlines and retries

The [bounds benchmark](../bench/core.mts) measures the cost of managing
work that finishes immediately. For the combined case, a deadline owns a
retry loop. Each attempt acquires and releases a resource. The first two
report `Busy` and the third succeeds. No backoff or network delay enters
the timed loop.

```sh
node bench/core.mts --bounds
bun bench/core.mts --bounds
node bench/core.mts --bounds --promises
```

These local measurements compare the 0.9 working tree immediately before
and after the performance pass. Each cell gives completed operations per
second, rounded to the nearest thousand. Higher is better. The last column
counts Node promise initializations per operation, including the caller's
await, measured separately with `async_hooks`.

| Operation                                 | Node 26.8.1 before → after | Bun 1.4.5 before → after | Promises |
| ----------------------------------------- | -------------------------: | -----------------------: | -------: |
| Empty scope                               |              949k → 1,332k |          1,635k → 2,302k |    9 → 8 |
| Deadline, immediate success               |              813k → 1,095k |          1,379k → 1,981k |   11 → 8 |
| Deadline with one resource                |                598k → 749k |          1,065k → 1,401k |  18 → 16 |
| Retry, first attempt succeeds             |              952k → 1,291k |          1,389k → 2,065k |  11 → 10 |
| Retry, all three fail                     |                318k → 432k |              512k → 710k |  29 → 26 |
| Deadline with three resource acquisitions |                147k → 180k |              228k → 268k |  64 → 61 |
| Async recovery, runtime                   |            2,023k → 2,040k |          3,600k → 3,764k |   10 → 9 |
| Async recovery, optimized                 |          16,812k → 17,072k |        18,547k → 17,525k |    4 → 4 |

Each process warms up three times and reports the median of seven samples
of 16,384 operations. The table takes the median of three process runs per
version, reversing the run order for the middle pair. Async recovery
alternates a success and a handled `Missing`. The separate synchronous
fixture counts a success, a handled failure and an unhandled failure as
one unit. Recovery timings varied across runs. The optimizer removes a
redundant check, with no consistent throughput gain across engines.

A zero budget now skips the scope and generator factory completely. That
case went from ten promise initializations to two. It measures the cost of
declining to start work. It says nothing about cancellation latency once
a task has started.

## Consumer type checking

Run `bun run bench:types` to rebuild the package and check generated consumers
through its public exports. The [benchmark](../scripts/bench-types.ts) prints
a summary and writes the raw samples, compiler version and machine details to
`bench-results.types.json`. CI archives the file with the test evidence.
Type errors fail the run. Timing thresholds can wait for a history of CI runs.

In the earlier scope optimization pass, median check time for 256 launches
with distinct child errors fell from
**197 ms to 35 ms** and instantiations fell from 29,792 to 22,874. Previously
each launch included the full `ExitError` union. Now the generator combines
child domain errors and the scope adds the common failure types once.
The launch can still report cancellation. A joined handle returns the full
`Exit` and the outer result preserves the primary error inside `Suppressed`.

Doubling the number of distinct tags still costs more than doubling the
number of launches with one shared error. The sequential and scoped
fixtures now show similar costs at 256 tags.

### Local baseline

The table below uses the 0.10 development declarations. Comparing
the same harness just before and after the editor hover changes, the
256-step sequential case took 85 → 82 ms and the scoped case 83 → 81 ms.
These small differences fall within run-to-run variation.

TypeScript 7.1.1-rc on an Apple M5, macOS arm64. Each cell shows median
check time in milliseconds with the observed minimum and maximum. A zero
is below the compiler's reporting precision.

| Fixture              |   8 |  32 |        128 |        256 |
| -------------------- | --: | --: | ---------: | ---------: |
| Plain union          |   0 |   0 |          1 |    2 (1–2) |
| `either` + `attempt` |   1 |   3 | 22 (21–23) | 82 (81–96) |
| `scoped` + `attempt` |   1 |   3 | 22 (21–23) | 81 (80–86) |
| `spawn`, distinct    |   1 |   2 | 12 (12–14) | 38 (36–42) |
| `spawn`, shared      |   1 |   2 |    4 (4–7) |  10 (9–10) |

Type instantiations were identical across all five samples of each fixture.

| Fixture              |     8 |    32 |    128 |    256 |
| -------------------- | ----: | ----: | -----: | -----: |
| Plain union          |     0 |     0 |      0 |      0 |
| `either` + `attempt` | 1,296 | 2,016 |  4,896 |  8,736 |
| `scoped` + `attempt` | 1,535 | 2,711 |  7,415 | 13,687 |
| `spawn`, distinct    | 2,069 | 4,373 | 13,589 | 25,877 |
| `spawn`, shared      | 1,964 | 3,908 | 11,684 | 22,052 |

Each size counts steps in one async generator or members of a declared
union for the plain control. Each step contributes a distinct tag and
numeric literal payload, except the shared control where every launch
uses the same pair. A caller switches on the inferred tag, checks each
payload and requires `never` in the default branch. The scoped fixtures
also account for cancellation, rejection and suppressed failures.

The harness alternates fixture order, discards one warmup pass and takes
five samples in fresh compiler processes. It reads `Check time` from
`tsc --extendedDiagnostics` with strict checking, NodeNext resolution,
`skipLibCheck` and single-threaded compilation. This excludes build time,
startup and parsing. Editor latency and incremental builds need separate
measurements.

### 0.10 scope callbacks

The following local measurements compare the first 0.10 checkpoint (`52116f0`)
with direct signal callbacks and updated task inference. Both runs used
the same 256-step fixtures on TypeScript 7.1.1-rc. Instantiations count
compiler work. The timings are median check times from five processes.

| Fixture                  | Instantiations before → after | Check time before → after |
| ------------------------ | ----------------------------: | ------------------------: |
| Sequential attempts      |                 8,001 → 8,001 |                81 → 83 ms |
| Scoped attempts          |               13,462 → 12,924 |                83 → 85 ms |
| Spawn, 256 distinct tags |               31,829 → 25,882 |                38 → 36 ms |
| Spawn, one shared tag    |               27,239 → 22,057 |                 10 → 9 ms |

Inferring each launch from the task's return type avoids repeatedly
extracting it from the entire callback. Small timing differences can
vary across runs. Reproduce with `bun run bench:types`.

## Async attempt

These measurements predate 0.10. The current fixture compares eager
`capture(work)` with lazy `attempt(work)` after the removal of `raise`.

The fixture runs a sequential async generator with one step. The work returns
a fulfilled promise or rejects with a shared error. These local medians measure
runner overhead, with no I/O or optimizer. Each of five processes per engine
took three warmups and seven timed samples of 16,384 calls. Rates are the
median of the process medians, in millions of calls per second.

| Runtime     | Outcome   | `yield* await raise(work)` | `yield* attempt(work)` |
| ----------- | --------- | -------------------------: | ---------------------: |
| Node 26.8.1 | Success   |                       3.57 |                   5.50 |
| Node 26.8.1 | Rejection |                       1.41 |                   1.73 |
| Bun 1.4.5   | Success   |                       4.45 |                   6.81 |
| Bun 1.4.5   | Rejection |                       1.69 |                   2.00 |

Node's `async_hooks` counted 14 promise initializations per success with
`raise` and 10 with `attempt`. Rejections took 19 and 14 respectively.

```sh
node bench/core.mts --attempt
bun bench/core.mts --attempt
node bench/core.mts --attempt --promises
```

### Optimizing two attempts

The fixture reads a number and posts it. Both calls return promises. The
second step maps rejection to a domain error. Rates are millions of complete
flows per second with no I/O. Each cell is the median of three process
medians with the same warmups and sample sizes as above. The previous
optimizer called the lazy operation's `run()` method for each step. The new
optimizer emits a direct `try` block around each awaited invocation.

| Runtime     | Outcome   | Generator | Previous optimizer | Direct lowering |
| ----------- | --------- | --------: | -----------------: | --------------: |
| Node 26.8.1 | Success   |      1.76 |               4.20 |           10.69 |
| Node 26.8.1 | Rejection |      0.92 |               1.68 |            2.26 |
| Bun 1.4.5   | Success   |      3.23 |               4.24 |           11.66 |
| Bun 1.4.5   | Rejection |      1.71 |               2.28 |            3.66 |

On Node, the optimized success path dropped from 18 promise initializations
to 8. Rejection dropped from 16 to 6. Run the current comparison with:

```sh
node bench/core.mts --attempt-optimizer
bun bench/core.mts --attempt-optimizer
node bench/core.mts --attempt-optimizer --promises
```

## Core runners

The batch fixtures feed 32 outcomes to `all` or `collectAll`. Promise inputs
are already fulfilled so the measurement captures the cost of combining them.
The scoped fixture drives 256 successive yields through one async `either`.
Rates are millions of calls per second for batches and millions of yields per
second for the scoped generator.

| Fixture                               | Node 26.14.0 before → after | Bun 1.4.5 before → after |
| ------------------------------------- | --------------------------: | -----------------------: |
| `all`, synchronous                    |                 3.60 → 7.50 |              6.82 → 6.81 |
| `collectAll`, synchronous             |                 4.27 → 5.89 |              6.72 → 8.07 |
| `all`, one promise                    |                 0.56 → 4.19 |              1.25 → 4.40 |
| `all`, four interleaved promises      |                 0.51 → 1.68 |              1.06 → 1.51 |
| `all`, 32 promises                    |                 0.48 → 0.48 |              0.72 → 0.72 |
| async `either` with `raise`, no scope |                 0.87 → 0.86 |              2.14 → 2.10 |
| scoped async `either`, per yield      |                 3.33 → 8.24 |             9.66 → 12.45 |

This historical comparison starts at v0.7.0. Each process runs three warmups and seven timed samples
of 16,384 calls or yields. The table gives the median of five process medians
per revision, alternating which revision ran first.

A separate Node run counts promise initializations with `async_hooks`. For
one promise in 32 inputs, the count fell from 67 to 3 per call. Four promises
took 11, down from 67. Scoped yields went from 7.05 to 5.04 per yield, including
the scope and generator. The heap probe forces GC inside a still-open scope
before and after its yields. After 100,000 yields the old runner retained about
24.4 MiB of additional heap. The new runner measured below 0.1 MiB locally.

```sh
node bench/core.mts
bun bench/core.mts
node bench/core.mts --promises
node --expose-gc bench/core.mts --heap
```

## Named stream selection

The current fixture drains 16,384 items through `signal.select` inside `scoped`.
Hot sources yield immediately. In the staggered case, one in four yields waits
an extra microtask, offset by source index. The table compares the original
selector and the optimized reader queue in millions of items per second.

| Inputs      | Node 26.14.0 before → after | Bun 1.4.5 before → after |
| ----------- | --------------------------: | -----------------------: |
| 1 hot       |                 2.90 → 4.24 |              4.54 → 6.75 |
| 8 hot       |                 3.65 → 5.13 |              5.65 → 7.36 |
| 64 hot      |                 2.60 → 5.08 |              5.39 → 7.52 |
| 8 staggered |                 3.83 → 5.03 |              4.94 → 6.94 |

Each process warms up with three drains and reports the median of nine timed
drains. These figures are the median of five processes per version, alternating
which version ran first. A separate Node run counts `PROMISE` initializations
with `async_hooks` during one drain, including the sources and consumer.
Eight hot inputs went from 14.01 to 10.00 promises per item.

```sh
node bench/select.mts
bun bench/select.mts
node bench/select.mts --promises
```

## Reproduce the cross-library comparison

The throughput and stream tables below use five benchmark files, the quick timing profile, and
one benchmark worker at a time. Both workers load the modules natively to avoid
Vite export-getter overhead in the timed code. Run the commands sequentially.

```sh
bun run bench --target node --quick
bun run bench --target bun --quick
```

The quick profile requests 1,000 ms of measurement per variant and 300 ms of
warmup. The runner writes Vitest JSON and a CSV for each runtime. The
[combined CSV](../bench-results.csv) records sample counts, latency percentiles,
and relative margins of error for all 120 variants per runtime. Its `hz`
column uses the reciprocal of mean latency. Vitest’s live display may
also show the mean of individual throughput samples, which differs when
latencies vary.

The separate Bun memory benchmark compares retained results and batch heap growth for
yeet and better-result. Run `bun run bench:memory` to reproduce the
[memory report](../memory-results.txt).

## Throughput

Rates below are batches per second, calculated as 1,000 divided by mean batch
latency in milliseconds. One overhead-suite batch invokes the fixture 64 times.
Each engine uses its own vanilla baseline. The runtime and lowered yeet
variants are imported from identical source, and their outputs are checked
before timing.

### Node 26.8.1

| Scenario            | Vanilla | better-result | yeet runtime | yeet lowered |
| ------------------- | ------: | ------------: | -----------: | -----------: |
| Sync single success | 463,291 |        38,134 |       39,807 |      351,852 |
| Sync two successes  | 321,425 |        35,902 |       35,721 |      200,294 |
| Sync failure        |   8,167 |        28,938 |       30,258 |      210,755 |
| Async two successes | 158,025 |        15,766 |       19,615 |       60,917 |
| Complex checkout    | 186,495 |        15,359 |       17,128 |       96,511 |

### Bun 1.4.5

| Scenario            | Vanilla | better-result | yeet runtime | yeet lowered |
| ------------------- | ------: | ------------: | -----------: | -----------: |
| Sync single success | 522,368 |        99,775 |      100,773 |      380,581 |
| Sync two successes  | 361,394 |        83,501 |       91,475 |      224,323 |
| Sync failure        |  53,816 |        92,751 |      100,820 |      543,754 |
| Async two successes | 148,865 |        25,223 |       29,303 |       85,563 |
| Complex checkout    | 162,106 |        33,331 |       44,003 |      101,000 |

## What The Transform Buys

Lowered throughput divided by runtime throughput for each fixture.

| Scenario            | Node 26.8.1 | Bun 1.4.5 |
| ------------------- | ----------: | --------: |
| Sync single success |       8.84× |     3.78× |
| Sync two successes  |       5.61× |     2.45× |
| Sync failure        |       6.97× |     5.39× |
| Async two successes |       3.11× |     2.92× |
| Complex checkout    |       5.63× |     2.30× |

## Streams

Each invocation drains 48 NDJSON records. Each measured batch contains 64 invocations.

| Runtime     | Manual parser | yeet stream | yeet stream lowered |
| ----------- | ------------: | ----------: | ------------------: |
| Node 26.8.1 |           705 |         199 |                 327 |
| Bun 1.4.5   |         2,327 |       1,046 |               1,422 |

Treat the Node stream result of 199 batches per second as a rough estimate.
Its relative margin of error was 19.33%.

## Broadcast

Run `node bench/broadcast.mts` or `bun bench/broadcast.mts`. Each sample sends 65,536 integers to every consumer and verifies each checksum. The table shows median source items per second across seven samples after two warmups, measured locally on arm64. The stalled consumer starts reading as the source produces item 32,768.

| Consumers and lag                    | Node 26.8.1 before | Node after | Bun 1.4.5 before | Bun after |
| ------------------------------------ | -----------------: | ---------: | ---------------: | --------: |
| 1 consumer, lag 1                    |          2,245,374 |  2,533,037 |        3,394,995 | 5,665,773 |
| 4 consumers, lag 2                   |          2,108,165 |  2,582,907 |        2,896,315 | 4,192,761 |
| 4 consumers, one stalled, lag 32,768 |            250,722 |  2,404,050 |        2,442,988 | 3,603,362 |

This earlier comparison isolates the queue change. See the [0.10 throughput
table](#scope-and-broadcast-throughput) for the latest backpressure measurements.

The original branch queue shifted one item off the front for every read. The revised queue advances an index, releases consumed references, and compacts a large backlog in batches. Add `--stress` for one checksum-verified pass of one million source items across 32 consumers.

## Read With Appropriate Suspicion

These are microbenchmarks. Runtime version, CPU state, warmup, garbage
collection, and an ill-timed scheduler pause can move them around. Compare
shapes and orders of magnitude, inspect RME in the JSON report, and rerun the
suite on the machine that matters to you.

The transform is always optional. Unsupported syntax bails out to the runtime,
so a missing optimization is a performance result, not a semantic change.

---

[← Documentation](./README.md)
