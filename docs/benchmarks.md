[Guide](README.md) · [API reference](reference.md)

# Benchmarks

Start with the cost you can actually see in your application. If a job is
waiting for a bank, [inspect the pending work](diagnostics.md). If it spends
its time processing thousands of tiny results, measure a representative loop
with and without the [optimizer](optimizer.md).

These are local samples on Node 26.8.1 and Bun 1.4.5. Run the commands from
the repository root after `bun install`. Run one benchmark at a time.
Compare like units and repeat the measurement on your deployment hardware.
The bank in these tests has impeccable latency and no customers.

## Scope and schema allocation costs

The [allocation fixture](../bench/allocations.mts) checks the result of each
batch. Each row uses a fresh process, three warmups and the median of seven
samples of 4,096 operations. Times are nanoseconds per operation. The worker
row measures one item in a shared pool of eight workers.

| Operation                                | Fixture      | Node ns | Bun ns | V8 bytes |
| ---------------------------------------- | ------------ | ------: | -----: | -------: |
| Empty scope                              | `scope`      |     517 |    332 |    1,904 |
| Four immediate children                  | `group`      |   2,713 |  2,326 |   12,143 |
| Acquire and release one resource         | `lease`      |     864 |    495 |    4,370 |
| Three attempts returning Busy            | `retry`      |   1,238 |    925 |    6,203 |
| One bounded worker                       | `worker`     |     697 |    607 |    3,487 |
| Parse a successful exit                  | `parse`      |      73 |     57 |      692 |
| Parse an exit with eight cleanup defects | `suppressed` |     298 |    226 |    2,662 |
| Delegate a thunk                         | `attempt`    |     577 |    260 |    2,749 |
| Delegate an existing promise             | `pending`    |     569 |    251 |    2,664 |

Replace `group` with any fixture name from the table. Omit the name to run
the cases together, which can change JIT and garbage collection behavior.

```sh
node bench/allocations.mts group
bun bench/allocations.mts group
node --expose-gc bench/allocations.mts retained
```

V8 counts cumulative allocation, including objects already collected.
To investigate retention, use the separate `retained` run. It holds weak
references to sampled signals and reports how many remain live after GC.
Bun does not expose the equivalent V8 allocation counter.

### Void release allocation

The [lease fixtures](../bench/allocations.mts) measure one acquisition with
a synchronous or async void callback. Run `node bench/allocations.mts lease`
and `node bench/allocations.mts lease-async`. On Node 26.14.0, nine paired
fresh-process runs per fixture using the same benchmark on both revisions
gave these medians of batch medians.

| Release          | P0 (`4c73e20`) bytes | P1 bytes | P0 ns | P1 ns |
| ---------------- | -------------------: | -------: | ----: | ----: |
| Synchronous void |                4,357 |    4,329 |   840 |   823 |
| Async void       |                4,408 |    4,384 |   840 |   826 |

The initial typed release prototype allocated an extra 184 bytes on the
synchronous path. Only explicit `{ release }` callbacks now need a result
observer. The iterator also creates an empty terminal result only when
needed. The small differences above are within the observed variation.

## Resource composition

Run `node bench/allocations.mts resource-direct`, then repeat with
`resource-delegated` and `resource-composed`. Each fixture opens two
dependent resources with immediate void cleanup. These Node 26.14.0
figures are medians across seven fresh processes per fixture.

| Two acquisitions               | ns per scope | V8 bytes per scope |
| ------------------------------ | -----------: | -----------------: |
| Direct calls                   |        1,225 |              5,639 |
| Delegate to an async generator |        1,249 |              6,403 |
| Acquire a reusable description |        1,397 |              6,901 |

The initial implementation allocated 8,103 bytes per scope against 5,636
for direct calls. Driving the outer builder directly and using a one-step
iterator for each leaf cut the allocation overhead from 44% to 22%.
Nested builders still flatten returned outcomes, and each delegation has
its own state. The async driver handles cancellation and iterator cleanup.

Direct calls still take the existing acquisition path. Before and after
the change, a single `lease` measured 4,318 and 4,333 bytes per scope.
For `lease-async` it measured 4,400 and 4,397. Both differences fall
within run-to-run variation.

### Parallel and shared resources

Run `node bench/allocations.mts resource-pair` and repeat with
`resource-shared`. Both fixtures request two values in parallel. The first
opens and closes two independent handles. The second shares one open and
one release. Seven fresh Node 26.14.0 processes per case gave these medians.

| Operation                        | ns per scope | V8 bytes per scope |
| -------------------------------- | -----------: | -----------------: |
| Two independent handles          |        1,636 |              9,232 |
| Two consumers of a shared handle |        1,605 |              9,641 |

With an already resolved promise and empty cleanup, sharing costs 409
additional bytes here. Use it when the consumers need the same instance
or to avoid actual I/O. Sequential `resource-composed` in the same run
measured 1,386 ns and 6,929 bytes.

## Delegating parse

Run `node bench/delegation.mts observe runtime`, then replace `runtime`
with `compiled`. Use `inline` in place of `observe` for an immediately
awaited async `either` that delegates to `parse`. The validator immediately
returns a number. The harness compiles the call site outside the timed loop
and checks every batch's sum.

These are medians across seven fresh processes per case on Node 26.14.0
and Bun 1.4.5. Each process warms up for 13 batches and measures seven
batches of 65,536 calls. The baseline uses the same harness on `acc3e31`.
V8 allocation counts are specific to this warmed loop.

| Operation                                    | Node ns per call | Bun ns per call | V8 bytes per call |
| -------------------------------------------- | ---------------: | --------------: | ----------------: |
| Await parse before delegation                |               27 |              29 |               138 |
| Await parse at runtime                       |               69 |              48 |               138 |
| Await parse with optimizer                   |               28 |              29 |               138 |
| Inline flow at runtime                       |              569 |             298 |             2,574 |
| Inline flow with optimizer                   |              524 |             275 |             2,575 |
| Inline flow with experimental async lowering |              221 |             166 |             1,979 |

Sharing the iterator method avoids the original 38 bytes per promise.
Changing the prototype still costs time at runtime. The optimizer skips
that step for immediately awaited calls. In the inline flow, only the
outer promise qualifies. The inner `yield* parse(...)` still needs its
iterator. Experimental lowering can change scheduling.

A separate seven-process comparison with `node bench/allocations.mts scope`
went from 423 to 478 ns and 1,884 to 1,897 bytes. The four-task `group`
went from 2,585 to 2,723 ns and 11,921 to 11,930 bytes. The allocation
ranges overlapped for both fixtures.

## Diagnostics under load

Run `bun run bench:diagnostics` to compare the same jobs with tracing off
and on. The [fixture](../bench/diagnostics.mts) warms up 100 jobs and times
1,000 per case. Each cell gives **p50 / p95 / p99 in microseconds**.
The median describes a typical job. Look at p99 for the slowest few calls,
where scheduling and garbage collection can dominate a single run.

| Runtime | Workload      |             Off |            Traced |
| ------- | ------------- | --------------: | ----------------: |
| Node    | Burst         |   34 / 80 / 113 |    58 / 132 / 241 |
| Node    | Slow consumer | 238 / 292 / 481 | 290 / 482 / 1,102 |
| Node    | Cancel        |   25 / 69 / 136 |    57 / 119 / 212 |
| Bun     | Burst         |   28 / 46 / 316 |     47 / 68 / 361 |
| Bun     | Slow consumer |   45 / 65 / 304 |     63 / 80 / 349 |
| Bun     | Cancel        |    22 / 40 / 50 |     42 / 69 / 368 |

- **Burst** launches and joins 64 immediate children with `forkAll`.
- **Slow consumer** drains 64 items with eight workers. The reader pauses
  one event-loop turn after every four results.
- **Cancel** times parent abort through joined shutdown of 64 waiting forks.
  It excludes launch and checks that every abort listener ran.

Timing excludes snapshot inspection and formatting. The separate allocation
measurement includes setup, assertions and the final snapshot. On Node the
burst allocated 150,937 bytes without tracing and 214,300 bytes with tracing.

### Disabled diagnostics

Without a traced parent signal, scopes check for context but produce no events,
read no trace clock and call no observer. The recorder and renderer live in
the separate diagnostics entry. [Measure your bundle](reference.md#bundle-size).

## Live inspection

For a dashboard, poll `trace.pending()`. Use `trace.snapshot()` when you also
need the timeline. Copying a long history on every refresh can cost more than
the work you're trying to observe.

The final section of `bun run bench:diagnostics` leaves one root open after
its workers finish. Each cell compares **pending / snapshot in microseconds**
over 101 reads after 20 warmups. Sub-microsecond readings approach timer
resolution. Watch how the cost scales with retained events.

| Workers | Events retained |         Node |          Bun |
| ------: | --------------: | -----------: | -----------: |
|     100 |             301 |  0.29 / 0.33 |  0.33 / 0.50 |
|  10,000 |          30,001 | 0.21 / 19.38 |  0.17 / 8.75 |
|  50,000 |         150,001 | 0.25 / 72.00 | 0.13 / 42.83 |
|  50,000 |           1,024 |  0.21 / 0.67 |  0.13 / 1.38 |
|  50,000 |               0 |  0.21 / 0.25 |  0.08 / 0.13 |

A [capacity limit](diagnostics.md#controlling-history) bounds event history.
Open operations stay visible until they finish.

## Ferry credit recovery

The [credit fixture](../bench/recovery.mts) cycles through an exact duplicate,
a disputed fare and a new credit. It checks all three outcomes against the
interpreter and verifies the total. Local aliases hide selected calls from
the optimizer to isolate [each transformation](optimizer.md#recovering-a-payment).

```sh
node bench/recovery.mts
bun bench/recovery.mts
```

Median nanoseconds per credit over 15 samples of 60,000 credits after four
warmups. Lower is faster.

| Stage                      |  Node |  Bun |
| -------------------------- | ----: | ---: |
| Interpreter                | 306.4 | 99.7 |
| Generator lowering only    |  33.7 | 27.8 |
| Add static dispatch        |  26.5 | 27.6 |
| Inline the credit producer |  22.4 | 23.7 |

Generator lowering accounts for most of the difference. This fixture isolates
a synchronous bank operation. [The whole ferry](nightmare-ferry.md) also pays for
streaming, scheduling, cancellation and cleanup.

## Wrapped async attempts

Run `node bench/core.mts --attempt-optimizer` and repeat with
`--promises` for promise counts. For Bun omit `--promises`.
The [fixture](../bench/core.mts) compares direct attempts, a wrapper
that hides both attempts from import analysis, and settled outcomes.
The failure case maps a rejection or delegates a `Left`.

Each cell gives **success / failure** in millions of operations per
second, except the last column. Local samples on Node 26.14.0 and Bun
1.4.5 use seven batches of 16,384 calls after three warmups.

| Path                          |        Node |         Bun | Node promises per call |
| ----------------------------- | ----------: | ----------: | ---------------------: |
| Direct attempts, interpreter  | 1.59 / 0.91 | 3.34 / 1.71 |                14 / 18 |
| Direct attempts, lowered      | 4.98 / 1.57 | 5.13 / 2.21 |                14 / 18 |
| Wrapped attempts, interpreter | 1.73 / 0.95 | 3.21 / 1.77 |                14 / 18 |
| Wrapped attempts, lowered     | 4.89 / 1.59 | 4.89 / 2.11 |                14 / 18 |
| Settled outcomes, interpreter | 1.80 / 1.32 | 2.74 / 2.17 |                12 / 17 |
| Settled outcomes, lowered     | 6.07 / 3.26 | 5.99 / 3.22 |                14 / 18 |

These immediate operations isolate scheduling costs. Preserving the
iterator and completion boundaries costs extra promises for settled
outcomes. [Async lowering remains experimental](optimizer.md#async-steps).

## More workloads

| Question                                      | Command                                   |
| --------------------------------------------- | ----------------------------------------- |
| What does the sequential runner cost?         | `node bench/core.mts`                     |
| How do attempts handle success and rejection? | `node bench/core.mts --attempt`           |
| Can the optimizer simplify two async steps?   | `node bench/core.mts --attempt-optimizer` |
| How much do deadlines and retries add?        | `node bench/core.mts --bounds`            |
| What does a generator worker cost per item?   | `node bench/workers.mts`                  |
| How does a stalled reader affect delivery?    | `node bench/broadcast.mts`                |
| How do named sources share turns?             | `node bench/select.mts`                   |

The paired optimizer fixtures explicitly enable `experimentalAsync` to
measure async lowering. Default builds keep async generators on the runtime.

Substitute `bun` for `node` to compare engines. On Node, append `--promises`
to a core or worker run to count promise initializations separately from timing.

## Consumer type checking

Run `bun run bench:types` to build Yeet and type-check generated consumers
through the public exports. The [script](../scripts/bench-types.ts) writes
compiler and machine details, type instantiations and timing samples to
`bench-results.types.json`. Compare the same compiler and union sizes when
investigating slow editor feedback.

## Throughput

Run the quick suite for a broader comparison of plain JavaScript,
`better-result`, the Yeet runtime and generated code.

```sh
bun run bench:quick:node
bun run bench:quick:bun
```

The runner writes Vitest JSON and CSV per runtime. Check the batch size in
the [fixtures](../bench/) before converting batches per second into operations
per second. The CSV's `hz` is the reciprocal of mean latency. Use sample counts
and margins of error to judge close results. Run `bun run bench:memory` to
compare retained results and batch heap growth on Bun.
