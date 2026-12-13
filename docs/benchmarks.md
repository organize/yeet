[← README](../README.md) · [Documentation](./README.md)

# Benchmarks

The overhead suite runs equivalent fixtures as plain JavaScript with
`try`/`throw`/`catch`, with the installed `better-result`, through yeet's normal
generator runtime, and through source transformed by yeet's unplugin. Stream
rows compare a small manual NDJSON parser with yeet's full stream helper before
and after lowering.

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

For 256 launches with distinct child errors, median check time fell from
**197 ms to 35 ms** and instantiations fell from 29,792 to 22,874. Previously
each launch included the full `ExitError` union. Now the generator combines
child domain errors and the scope adds the common failure types once.
The launch can still report cancellation. A joined handle returns the full
`Exit` and the outer result preserves the primary error inside `Suppressed`.

Doubling the number of distinct tags still costs more than doubling the
number of launches with one shared error. The sequential and scoped
fixtures now show similar costs at 256 tags.

### Local baseline

TypeScript 7.1.1-rc on an Apple M5, macOS arm64. Each cell shows median
check time in milliseconds with the observed minimum and maximum. A zero
is below the compiler's reporting precision.

| Fixture              |   8 |  32 |        128 |        256 |
| -------------------- | --: | --: | ---------: | ---------: |
| Plain union          |   0 |   0 |          1 |    1 (1–2) |
| `either` + `attempt` |   1 |   2 | 12 (11–12) | 37 (35–39) |
| `scoped` + `attempt` |   1 |   2 |         11 | 35 (34–38) |
| `spawn`, distinct    |   1 |   2 | 12 (11–12) | 35 (34–42) |
| `spawn`, shared      |   1 |   2 |          4 |   8 (8–10) |

Type instantiations were identical across all five samples of each fixture.

| Fixture              |     8 |    32 |    128 |    256 |
| -------------------- | ----: | ----: | -----: | -----: |
| Plain union          |     0 |     0 |      0 |      0 |
| `either` + `attempt` | 1,236 | 1,716 |  3,636 |  6,196 |
| `scoped` + `attempt` | 1,412 | 2,252 |  5,612 | 10,092 |
| `spawn`, distinct    | 1,794 | 3,834 | 11,994 | 22,874 |
| `spawn`, shared      | 1,710 | 3,462 | 10,470 | 19,814 |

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

The baseline is v0.7.0. Each process runs three warmups and seven timed samples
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

Each run drains 16,384 items through `signal.select` inside async `either`.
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

## Reproduce It

These measurements use five benchmark files, the quick timing profile, and
one benchmark worker at a time. Both workers load the modules natively to avoid
Vite export-getter overhead in the timed code. Run the commands sequentially.

```sh
bun run bench --target node --quick
bun run bench --target bun --quick
```

The quick profile requests 1,000 ms of measurement per variant and 300 ms of
warmup. The runner writes Vitest JSON and a CSV for each runtime. The
[combined CSV](../bench-results.csv) records sample counts, latency percentiles,
and relative margins of error for the published run.

The separate Bun memory benchmark compares retained and transient allocations for
yeet and better-result. Run `bun run bench:memory` to reproduce the
[memory report](../memory-results.txt).

## Throughput

Rates below are batches per second, calculated as 1,000 divided by mean batch
latency in milliseconds. One overhead-suite batch invokes the fixture 64 times.
Each engine uses its own vanilla baseline. The runtime and lowered yeet
variants are imported from identical source, and their outputs are checked
before timing.

### Node 26.14.0

| Scenario            | Vanilla | better-result | yeet runtime | yeet lowered |
| ------------------- | ------: | ------------: | -----------: | -----------: |
| Sync single success | 479,001 |        39,672 |       41,879 |      367,716 |
| Sync two successes  | 368,262 |        36,403 |       37,543 |      207,638 |
| Sync failure        |  18,259 |        31,590 |       31,694 |      214,609 |
| Async two successes | 153,868 |        16,898 |       13,519 |       61,926 |
| Complex checkout    | 191,487 |        15,954 |       18,710 |      117,799 |

### Bun 1.4.5

| Scenario            | Vanilla | better-result | yeet runtime | yeet lowered |
| ------------------- | ------: | ------------: | -----------: | -----------: |
| Sync single success | 528,338 |       111,879 |      130,573 |      412,824 |
| Sync two successes  | 343,029 |        95,685 |      108,233 |      300,976 |
| Sync failure        |  54,055 |       102,506 |      124,780 |      593,220 |
| Async two successes | 158,524 |        25,289 |       23,402 |       93,869 |
| Complex checkout    | 183,196 |        40,471 |       52,973 |      122,991 |

## What The Transform Buys

Lowered throughput divided by runtime throughput for each fixture.

| Scenario            | Node 26.14.0 | Bun 1.4.5 |
| ------------------- | -----------: | --------: |
| Sync single success |        8.78× |     3.16× |
| Sync two successes  |        5.53× |     2.78× |
| Sync failure        |        6.77× |     4.75× |
| Async two successes |        4.58× |     4.01× |
| Complex checkout    |        6.30× |     2.32× |

## Streams

Each invocation drains 48 NDJSON records. Each measured batch contains 64 invocations.

| Runtime      | Manual parser | yeet stream | yeet stream lowered |
| ------------ | ------------: | ----------: | ------------------: |
| Node 26.14.0 |         1,479 |         682 |                 871 |
| Bun 1.4.5    |         2,694 |       1,124 |               1,522 |

## Broadcast

Run `node bench/broadcast.mts` or `bun bench/broadcast.mts`. Each sample sends 65,536 integers to every consumer and verifies each checksum. The table shows median source items per second across seven samples after two warmups, measured locally on arm64. The stalled consumer starts reading as the source produces item 32,768.

| Consumers and lag                    | Node 26.8.1 before | Node after | Bun 1.4.5 before | Bun after |
| ------------------------------------ | -----------------: | ---------: | ---------------: | --------: |
| 1 consumer, lag 1                    |          2,245,374 |  2,533,037 |        3,394,995 | 5,665,773 |
| 4 consumers, lag 2                   |          2,108,165 |  2,582,907 |        2,896,315 | 4,192,761 |
| 4 consumers, one stalled, lag 32,768 |            250,722 |  2,404,050 |        2,442,988 | 3,603,362 |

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
