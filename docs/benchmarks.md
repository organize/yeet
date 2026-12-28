[Guide](README.md) · [API reference](reference.md)

# Benchmarks

**Compare results within a table.** These local measurements span several
Yeet revisions, runtime versions and batch sizes. Even a repeated fixture
name like `lease` can refer to a different experiment. Arrows read
**before → after** on the same runtime. A slash separates measurements
in the order named above the table.

| What are you investigating?          | Where to start                                                      | What to compare                                          |
| ------------------------------------ | ------------------------------------------------------------------- | -------------------------------------------------------- |
| Repeated refusals                    | [Scope bodies and retry policies](#scope-bodies-and-retry-policies) | Compare direct callbacks and generator bodies            |
| Joining failed releases              | [Cleanup and direct scopes](#cleanup-and-direct-scopes)             | Time and allocation for joins, scopes and retries        |
| Comparing a refactor                 | [Comparing schedules](#comparing-schedules)                         | Search, replay, isolated inputs and shrinking            |
| A search that grows with each choice | [Schedule search](#schedule-search)                                 | Heap held during search and time for the same run budget |
| A slow shutdown                      | [Reader shutdown](#reader-shutdown)                                 | Before and after the shutdown change for each reader     |
| The cost of opening a dependency     | [Resource composition](#resource-composition)                       | Direct, composed and shared acquisition                  |
| The cost of recording work           | [Diagnostics under load](#diagnostics-under-load)                   | Tracing off and on for the same job and percentile       |
| A slow dashboard                     | [Live inspection](#live-inspection)                                 | Reading pending work vs. copying history                 |
| A slow editor                        | [Consumer type checking](#consumer-type-checking)                   | Same compiler, fixture and union width                   |

**Allocated bytes** count everything V8 allocated during an operation,
including objects already collected. **Retained bytes** measure heap
growth between two post-GC samples. A fast run can allocate heavily and leave
little behind. For timings and bytes, lower is better. For throughput,
higher is better.

Run commands from the repository root after `bun install`. Run one fixture
at a time and repeat close comparisons on your deployment hardware. If a
job is waiting for the bank, [inspect the pending work](diagnostics.md)
first. The bank in these tests has impeccable latency and no customers.

## Cleanup and direct scopes

The [cleanup fixture](../bench/cleanup.mts) measures three versions in order.
The first used a WeakMap (`7c1dacd`). The second stored incidents on the
error (`84d78ef`). The third adds direct fork returns, a callback stack
for typed releases and a faster merge for overlapping reports.

Each cell shows **WeakMap → explicit reports → optimized reports**.
The first seven rows join already settled results. The remaining rows
include the work of opening and closing scopes.

| Operation                          |               Node ns |                Bun ns |                 V8 bytes |
| ---------------------------------- | --------------------: | --------------------: | -----------------------: |
| Two successes                      |          24 → 18 → 18 |          19 → 15 → 16 |          262 → 110 → 107 |
| Two refusals                       |          28 → 18 → 16 |          19 → 11 → 11 |              228 → 1 → 1 |
| Refusal and failed release         |          56 → 27 → 28 |          42 → 21 → 22 |            691 → 90 → 90 |
| Two independent failed releases    |         202 → 53 → 30 |          94 → 53 → 25 |          952 → 379 → 146 |
| Report joined with its own release |          60 → 23 → 24 |          52 → 18 → 18 |              914 → 0 → 0 |
| Eight independent failed releases  |       261 → 197 → 145 |       233 → 269 → 171 |        1,153 → 968 → 625 |
| Same failed release eight times    |          40 → 44 → 45 |          51 → 34 → 34 |          238 → 201 → 197 |
| Four failed releases in one scope  | 2,294 → 2,666 → 1,772 |   1,366 → 1,301 → 913 |  10,351 → 10,486 → 7,470 |
| Successful release                 |   1,025 → 1,282 → 887 |       559 → 538 → 426 |    4,545 → 4,494 → 3,905 |
| One failed release                 |   1,107 → 1,139 → 855 |       638 → 581 → 446 |    5,084 → 5,143 → 3,961 |
| Refusal and release in one scope   | 1,372 → 1,514 → 1,083 |       839 → 788 → 666 |    6,494 → 6,545 → 5,390 |
| Nested scope with failed release   | 1,818 → 1,689 → 1,547 |   1,114 → 1,042 → 843 |    8,378 → 8,408 → 7,421 |
| Retry succeeds on second attempt   | 1,152 → 1,161 → 1,241 |       686 → 692 → 672 |    5,616 → 5,626 → 5,858 |
| Failed release stops retry         | 1,288 → 1,188 → 1,046 |       973 → 900 → 761 |    7,040 → 7,091 → 5,949 |
| Two-child race via generator       | 2,241 → 2,173 → 2,508 | 1,571 → 1,584 → 1,669 | 10,585 → 10,512 → 10,535 |

Returning the [race handle directly](concurrency.md#scoped-forks) took
**1,731 ns on Node, 1,200 ns on Bun and 7,766 V8 bytes**. Both versions
still start two children and join the loser. The direct form skips the
outer generator and its delegation cursor. The generator race itself
got slower on both runtimes. Node also spent more time on a successful
retry and on repeating a single failure eight times.

For a pair of failed releases the join can compare two incident references
directly. A larger join reuses its set of incidents when merging the primary
report. Callback-only scopes use a list until a native disposer, tracing or
a shared resource needs the full stack. A promoted stack keeps the original
registration order.

Run `node bench/cleanup.mts --direct` and `bun bench/cleanup.mts --direct`.
For older revisions copy the same fixture into `bench/` and omit `--direct`.
These are medians of five fresh processes per runtime and version, reversing
revision order on alternate runs. Each process discarded three warmups and
took the median of seven batches. Node 26.14.0 reports cumulative V8
allocation. Values near zero include sampling noise. Bun 1.5.0 reports time
only. These tiny in-memory tasks make scheduling costs especially visible.

### Size and type checking

Bundling a browser entry that re-exports `scoped` with Bun 1.5.0
(`build --minify --target=browser --format=esm`, then `gzip -9`) took
9,789 → 9,902 → 10,121 bytes. Re-exporting the entire root took
12,961 → 13,252 → 13,479 bytes. The `either` entry alone stayed at
1,346 bytes across the two explicit versions, up from 1,301 bytes.

At width 128, the [consumer fixtures](../scripts/bench-types.ts) on TypeScript
7.1.2 used 9,940 → 10,112 → 10,247 instantiations for `scoped` and
45,259 → 42,766 → 44,363 for the resource graph. Median check times were
25 → 24 → 23 ms and 15 → 14 → 13 ms respectively. The close timing
differences are small enough to treat as noise. Each revision exhaustively
checks its own error tags.

## Scope and schema allocation costs

The [allocation fixture](../bench/allocations.mts) checks the result of each
batch. Each row uses a fresh process, three warmups and the median of seven
samples of 4,096 operations. Times are nanoseconds per operation. The worker
row measures one item in a shared pool of eight workers.

| Operation                                | Fixture      | Node 26.8.1 ns | Bun 1.4.5 ns | V8 bytes |
| ---------------------------------------- | ------------ | -------------: | -----------: | -------: |
| Four immediate children                  | `group`      |          2,713 |        2,326 |   12,143 |
| One bounded worker                       | `worker`     |            697 |          607 |    3,487 |
| Parse a successful exit                  | `parse`      |             73 |           57 |      692 |
| Parse an exit with eight cleanup defects | `suppressed` |            298 |          226 |    2,662 |
| Delegate a thunk                         | `attempt`    |            577 |          260 |    2,749 |
| Delegate an existing promise             | `pending`    |            569 |          251 |    2,664 |

Replace `group` with any fixture name from the table. Omit the name to run
the cases together, which can change JIT and garbage collection behavior.

```sh
node bench/allocations.mts group
bun bench/allocations.mts group
node --expose-gc bench/allocations.mts retained
```

To investigate retention, use the separate `retained` run. It holds weak
references to sampled signals and reports how many remain live after GC.
Bun does not expose the equivalent V8 allocation counter.

### Scope bodies and retry policies

For a single operation, [return the outcome directly](concurrency.md#start-a-scope).
The difference is easiest to see on a busy desk. The clerk refuses the
same request three times without sleeping. A tag list uses a fixed zero
delay. The handler reads `retryAfter` from the same refusal and returns zero.

| Fixture                | Work                             | Node ns | Bun ns | V8 bytes |
| ---------------------- | -------------------------------- | ------: | -----: | -------: |
| `scope`                | Empty generator returning 1      |     452 |    212 |    1,780 |
| `scope-direct`         | Return `right(1)`                |     435 |    185 |    1,417 |
| `scope-refused`        | Delegate one refusal             |     630 |    373 |    3,195 |
| `scope-direct-refused` | Return the refusal               |     405 |    168 |    1,329 |
| `retry`                | Generator, tag list              |   1,843 |  1,203 |   10,144 |
| `retry-tag`            | Generator, handler               |   1,850 |  1,146 |   10,143 |
| `retry-direct`         | Direct, tag list                 |   1,108 |    510 |    4,549 |
| `retry-direct-tag`     | Direct, handler                  |   1,189 |    506 |    4,551 |
| `lease`                | Acquire and release one resource |     729 |    369 |    3,635 |
| `fork`                 | Delegate one child               |     986 |    561 |    4,723 |

On this workload, switching a generator to a direct callback saves about
5.6 KB per three-attempt request. Choosing a handler over a tag list
changes allocation by at most two bytes. No network, timer or tracing
cost is included.

```sh
node bench/allocations.mts retry-direct-tag --long
bun bench/allocations.mts retry-direct-tag --long
```

Replace the fixture name to repeat another row. On an Apple M5, Node
26.14.0 and Bun 1.5.0 each ran five fresh processes per fixture, alternating
revision order. Each process discarded three warmups and reported the
median of seven batches of 16,384 operations. The table shows medians
across processes. Bytes count V8 allocations on Node.

To compare shared paths with 0.16.0, use the same harness with
`retry(policy, blocked)` in that checkout. Its empty scope allocated
1,780 bytes, one refusal 3,193 and three attempts 10,152. The initial
direct callback implementation at `6f97864` used 1,795, 3,210 and 10,188
respectively. Keeping fewer temporary values across suspension brought
these costs back within eight bytes of 0.16.0.

The empty generator measured 422 ns on Node in 0.16.0 versus 452 ns
here. Repeating just that comparison in 12 pairs gave medians of
425.5 and 431.5 ns, with overlapping ranges of 419–449 and 413–453 ns.
Three generator attempts took 1,868 ns on Node and 1,226 ns on Bun in
0.16.0. Treat small timing differences as noise until reproduced on
your workload.

### Reading a fork

These measurements compare 0.15 (`2f1b7a1`) against `9b5af5a` on Node 26.14.0 in five pairs of fresh processes.
Use the 0.15 checkout to reproduce the direct `await` fixture.
Run `node bench/allocations.mts fork --long` with each fixture name. Each
process warms up three times and reports the median of seven batches of
16,384 scopes. The table shows medians across processes. Use the same
harness for the baseline, replacing `signal.fork(success).join()` in
`fork-native` with the original native promise `signal.fork(success)`.

| Fixture       | Operation                         | V8 bytes before | V8 bytes after | ns before | ns after |
| ------------- | --------------------------------- | --------------: | -------------: | --------: | -------: |
| `fork`        | Delegate one child                |           5,024 |          4,689 |     1,123 |    1,000 |
| `join`        | Await the child directly          |           5,013 |          5,019 |     1,154 |    1,090 |
| `fork-native` | Await its native promise          |           5,010 |          4,671 |     1,169 |    1,125 |
| `fork-pair`   | Start two, delegate in order      |           7,376 |          7,326 |     1,678 |    1,555 |
| `singleton`   | A one-element `forkAll`           |           6,277 |          5,929 |     1,201 |    1,155 |
| `group`       | Four immediate tasks in `forkAll` |          11,573 |         10,712 |     2,522 |    2,518 |
| `spawn`       | Start and join a dependent task   |           5,620 |          5,349 |     1,238 |    1,150 |

The new handle needs to observe the handoff even if a child closes before
its caller reads the exit. A scope stores a single active child directly
and builds a set only when children overlap. Awaiting a thenable adds
promise machinery. The direct `await` row ends up close to the old byte
count. These success cases exclude the cost of retaining unread failures.

The current harness replaces `join` with `fork-helper`, which returns a handle
through an async function and delegates it. Use `fork-native` for `await job.join()`.

### Selecting a failure with `all`

Run `node bench/core.mts --all`. To compare with `be835df`, copy the same
benchmark into that checkout. Each process warms up three times and takes
the median of seven batches of 16,384 calls. These are medians across three
processes per version on Node 26.14.0, rounded to nanoseconds per call.

| Settled inputs                   | 0.15 behavior at `be835df` | With cleanup retained |
| -------------------------------- | -------------------------: | --------------------: |
| 32 successes                     |                        157 |                   154 |
| First refusal, then 31 successes |                        140 |                   167 |
| Two ordinary refusals            |                         18 |                    29 |
| Refusal and failed release       |                         18 |                    44 |

The last two rows use the same domain payload. Scanning the remaining
inputs costs time even when the first refusal wins unchanged. The last
row also builds a combined failure. This fixture reuses settled exits
and excludes running the tasks and closing the scope.

### Reader shutdown

Run `node bench/allocations.mts worker-stop --long`, substituting any
fixture below. The first row drains a pool of eight workers and measures
one item. Each remaining row includes starting a reader, taking one item
and stopping early. The worker, selection and broadcast rows include the
owning scope. The consumer stops with a domain refusal.

Node 26.14.0, five pairs of fresh processes, alternating order against
`65b2796` with the same harness. Each process warmed up three times and
reported the median of seven batches of 16,384 units. The table gives
the median across processes.

| Fixture          | V8 bytes before | V8 bytes after | ns before | ns after |
| ---------------- | --------------: | -------------: | --------: | -------: |
| `worker`         |           3,263 |          3,263 |       643 |      635 |
| `worker-stop`    |          14,810 |         14,766 |     2,385 |    2,369 |
| `select-stop`    |          12,542 |         12,486 |     3,526 |    3,538 |
| `broadcast-stop` |          24,833 |         24,590 |     8,053 |    8,017 |
| `consume-stop`   |           2,030 |          2,019 |       263 |      259 |

Small differences vary between processes. These fixtures exercise ordinary
delivery and early close. A suspended finalizer requires additional returns.
Closing a worker iterator with buffered results also sorts the undelivered
completions to merge cleanup failures in input order. The
[ownership tests](../src/ownership-laws.test.ts) exercise those paths.

### Repeated delegation

Run `node bench/allocations.mts lease-loop --long` and repeat with
`resource-loop`. Both open and release 64 leases per scope, using the
same already-resolved promise. The first delegates each acquisition
directly. The second delegates one synchronous resource builder that
opens the same leaves in sequence. Both report **per lease**, including
the amortized cost of opening and closing the scope.

On Node 26.14.0, five paired fresh-process runs compared 0.14
(`523bfe3`, running the same fixtures) with delegation-owned requests
and direct callback cleanup. Each cell shows the median of batch medians.

| 64 leases per scope | ns per lease | V8 bytes per lease |
| ------------------- | -----------: | -----------------: |
| `lease-loop`        |    274 → 203 |        1,227 → 963 |
| `resource-loop`     |    222 → 102 |          621 → 384 |

The direct loop suspends the async generator for each lease. With the
old cleanup path that cost 345 ns and 1,211 bytes per lease. The savings
come from awaiting ordinary release callbacks directly in reverse order.
Tracing, typed releases, native disposables and shared resources use the
native stack. The figures include cleanup and do not isolate opening time.

### Void release allocation

The [lease fixtures](../bench/allocations.mts) measure one acquisition with
a synchronous or async void callback. Run `node bench/allocations.mts lease`
and `node bench/allocations.mts lease-async`. On Node 26.14.0, nine paired
fresh-process runs per fixture compared `4c73e20` with typed release support
in `e1a6820`. These are medians of batch medians.

| Release          | V8 bytes before | V8 bytes after | ns before | ns after |
| ---------------- | --------------: | -------------: | --------: | -------: |
| Synchronous void |           4,357 |          4,329 |       840 |      823 |
| Async void       |           4,408 |          4,384 |       840 |      826 |

The initial typed release prototype allocated an extra 184 bytes on the
synchronous path. Only explicit `{ release }` callbacks now need a result
observer. The iterator also creates an empty terminal result only when
needed. The small differences above are within the observed variation.

## Resource composition

Run `node bench/allocations.mts resource-direct`, substituting any fixture
in the table below, and repeat with Bun. Each column compares 0.12.0
(`be495d9`) with the original 0.13 driver. Figures are medians across seven fresh processes per
fixture and version, alternating run order on Node 26.14.0 and Bun 1.4.5.
Allocation figures come from V8 only.

| Fixture                  | V8 bytes/scope | Node ns/scope | Bun ns/scope |
| ------------------------ | -------------: | ------------: | -----------: |
| `lease`                  |  4,335 → 4,330 |     903 → 909 |    530 → 557 |
| `disposable-direct`      |  4,503 → 4,480 | 1,312 → 1,260 |    589 → 596 |
| `disposable-description` |  5,510 → 4,542 | 1,407 → 1,217 |    681 → 608 |
| `resource-direct`        |  5,661 → 5,616 | 1,303 → 1,259 |    674 → 711 |
| `resource-composed`      |  6,883 → 5,358 | 1,382 → 1,276 |    801 → 689 |
| `resource-pair`          |  9,286 → 8,098 | 1,759 → 1,565 |  1,094 → 945 |
| `resource-shared`        |  9,705 → 8,488 | 1,561 → 1,426 |  1,158 → 976 |

For two dependent acquisitions with immediate void cleanup, the composed
description went from 22% above direct allocation to 5% below it. The
driver opens leaves in its own loop and registers each release before
resuming the builder. A single disposable description still costs 62 extra
bytes. Direct acquisition was slightly slower on Bun and faster on Node. These small
fixtures isolate protocol costs and omit application I/O.

### Parallel and shared resources

In the [0.12 → 0.13 comparison](#resource-composition), `resource-pair`
opens two independent handles. `resource-shared` serves two parallel
consumers with one open and one release. On Node 26.14.0 the original
0.13 driver allocated 8,488 vs. 8,098 bytes per scope, a 390-byte premium
for sharing. Use it when both consumers need the same instance or when
avoiding the second open matters.

### Delegated payloads

Run `node bench/allocations.mts resource-nested --long` with any name
below. Against `7592e69`, five fresh process pairs per fixture on Node
26.14.0 alternated run order with the same harness. Each figure is the
median across processes after three warmups and seven measured batches
of 16,384 operations per process.

| Fixture             | V8 bytes before | V8 bytes after | ns before | ns after |
| ------------------- | --------------: | -------------: | --------: | -------: |
| `attempt`           |           2,732 |          2,723 |       501 |      506 |
| `pending`           |           2,646 |          2,636 |       478 |      469 |
| `lease`             |           4,199 |          4,181 |       830 |      832 |
| `lease-typed`       |           4,718 |          4,693 |       878 |      872 |
| `disposable-direct` |           4,386 |          4,372 |     1,073 |    1,066 |
| `resource-direct`   |           5,468 |          5,439 |     1,143 |    1,117 |
| `resource-composed` |           5,216 |          5,211 |     1,123 |    1,121 |
| `resource-nested`   |           5,678 |          5,667 |     1,204 |    1,226 |
| `resource-typed`    |           5,127 |          5,123 |       927 |      959 |
| `resource-pair`     |           7,611 |          7,487 |     1,342 |    1,295 |
| `resource-shared`   |           8,104 |          8,036 |     1,246 |    1,234 |
| `spawn`             |           6,355 |          6,354 |     1,224 |    1,246 |

These measure ordinary values, including promises **of** outcomes.
A promise **inside** a success now requires waiting for that payload.
The [payload tests](../src/payload.test.ts) cover that extra work.
The nested fixture delegates the transaction through a second builder.
We repeated it and the spawn control after reducing the nested generator's
locals. The spawn implementation is unchanged and varied by one byte
in either direction. Small differences are within run-to-run variation.

At 256 inputs on TypeScript 7.1.2, `node scripts/bench-types.ts` measured
41,795 instantiations for distinct spawn failures (previously 43,847),
34,314 for ordered speculative failures (41,808) and 62,884 for a
heterogeneous resource graph (62,658).

### Shared acquisition rules

The [acquisition driver](../src/scope-resource.ts) checks cancellation,
joins in-flight factories and registers releases the same way for one-off
opens and builders. An experiment put both loops in one async function.
That added about 265 bytes to a two-open direct scope in the initial sample.
Keeping the awaits in their original frames avoided that cost. Parallel
branches also stopped allocating a public acquisition iterator per leaf.

Run `node bench/allocations.mts resource-direct --long`, replacing the
fixture name for each row. This comparison used the same updated harness
on `779e7e2` and the refactor, alternating order across seven process
pairs per row on Node 26.14.0. Each process measured seven batches of
16,384 scopes after three warmups. The longer samples reduce the influence
of startup costs. Compare within this table.

| Fixture                  | V8 bytes per scope | Node ns per scope |
| ------------------------ | -----------------: | ----------------: |
| `lease`                  |      4,215 → 4,199 |         957 → 961 |
| `lease-async`            |      4,216 → 4,200 |         921 → 914 |
| `lease-typed`            |      4,732 → 4,719 |         944 → 945 |
| `disposable-direct`      |      4,402 → 4,389 |     1,096 → 1,127 |
| `disposable-description` |      4,442 → 4,427 |     1,136 → 1,148 |
| `resource-direct`        |      5,496 → 5,467 |     1,171 → 1,178 |
| `resource-composed`      |      5,243 → 5,216 |     1,198 → 1,193 |
| `resource-typed`         |      5,158 → 5,125 |       999 → 1,048 |
| `resource-pair`          |      7,801 → 7,610 |     1,430 → 1,431 |
| `resource-shared`        |      8,221 → 8,106 |     1,278 → 1,289 |

The typed fixtures open one handle and return a successful outcome from
release. The largest allocation savings came from parallel pairs. Timing
was mixed, with the largest increase in the single-leaf typed builder.
The [packed consumer](../fixtures/package/consumer.mts) checks that direct
and composed forms infer the same iterator types for both release styles.

### Speculative acquisition

Use `node bench/allocations.mts first-ready-2` or replace `node` with
`bun`. Each row includes selection, joining every loser, delivery and final
release. Each batch runs 4,096 divided by the width selections. These are
medians across three fresh processes on Node 26.14.0 and Bun 1.5.0.

| Fixture           | V8 bytes/selection | Node ns | Bun ns |
| ----------------- | -----------------: | ------: | -----: |
| `first-ready-2`   |             16,083 |   4,186 |  1,961 |
| `first-ready-8`   |             42,518 |  10,323 |  5,979 |
| `first-ready-32`  |            148,406 |  34,583 | 20,157 |
| `first-late-2`    |             17,891 |   4,392 |  2,238 |
| `first-late-8`    |             52,501 |  12,678 |  7,299 |
| `first-late-32`   |            190,460 |  39,859 | 24,930 |
| `first-nested-2`  |             37,249 |   9,269 |  4,690 |
| `first-nested-8`  |            129,139 |  29,393 | 16,437 |
| `first-nested-32` |            495,688 | 111,252 | 63,722 |

`ready` opens immediately. In `late`, losers return a handle only after
cancellation. `nested` opens another pair in each candidate. Every selection
checks that exactly one handle reaches the caller and all close. For real
I/O, a slow loser can dominate delivery time. Limit the number of replicas
you start together.

`node --expose-gc bench/allocations.mts first-retained` holds 128 winners
in one scope. At width 32, the first implementation kept all 4,096 candidate
signals reachable through a disposer closure. Moving that closure out of
the search left 128 signals live at every width, then zero after scope
closure. At width 32 the sampled process heap during use fell from 11.64 to
8.90 MB. Heap totals include the harness and vary with GC.

On Node 26.14.0 and Bun 1.5.0, five paired processes compared ordinary
paths before (`40759be`) and after adding selection. V8 allocation stayed
within 18 bytes. Node shared acquisition was 3.6% slower in this sample. A separate 14-pair run
alternating execution order gave medians of 1,378.5 and 1,368.5 ns.
The median within-pair change was +1.9%. With that spread, the direction
of the timing difference is inconclusive.

| Fixture             |      V8 bytes |       Node ns |    Bun ns |
| ------------------- | ------------: | ------------: | --------: |
| `lease`             | 4,334 → 4,316 |     929 → 928 | 479 → 471 |
| `resource-composed` | 5,366 → 5,368 | 1,430 → 1,336 | 613 → 608 |
| `resource-shared`   | 8,494 → 8,494 | 1,624 → 1,682 | 871 → 877 |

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

## Comparing schedules

Run `node bench/replay.mts` or `bun bench/replay.mts`. Each row covers a
whole batch, including both programs for a differential check. The
[fixture](../bench/replay.mts) checks the results, warms up once and
times a second batch. These are medians of seven fresh process pairs
per runtime, alternating order against `64e11f0` with the same fixture.
Allocation is cumulative V8 allocation in decimal MB. Bun reports time
only.

| Workload                                            | Node 26.14.0 ms | Node allocated MB |  Bun 1.5.0 ms |
| --------------------------------------------------- | --------------: | ----------------: | ------------: |
| 512 schedules with nine named reads                 |   73.04 → 67.72 |     25.48 → 18.14 |   5.66 → 5.10 |
| Replay each of those schedules on a second program  | 143.87 → 137.85 |     48.75 → 36.43 |  11.11 → 8.71 |
| Compare 512 generated plans of 32 tickets           |   62.51 → 44.59 |    123.44 → 75.01 | 20.11 → 14.47 |
| Shrink 24 failures and find their passing neighbors |  101.78 → 97.43 |     28.76 → 21.40 |   9.71 → 7.49 |

The ticket case spends most of its work handling data. Each program
consumes the ticket array and returns the paid tickets twice, once in a
receipt. Yeet walks the input graph once to make three independent
copies for the saved case, the program and the check. A shared ticket
stays shared inside each copy. [The tills](testing.md#can-the-first-run-spoil-the-second)
show why the copies matter.

The other rows spend more time waiting for scheduler turns. A named
read now settles its own promise. Strict comparison still checks the
entire enabled menu at every decision, but it can reuse the verified
reference path. The smaller Node timing differences vary between runs.
The allocation savings are more consistent.

## Schedule search

Run `node --expose-gc bench/schedules.mts` or `bun bench/schedules.mts`.
The [fixture](../bench/schedules.mts) warms up once, measures retained
heap during a search, then times a separate search without forced GC.
These are medians from three fresh process pairs per runtime, alternating
order against `64e11f0` with the same fixture.

| Runtime      | Workload           | Retained bytes before → after | Search ms before → after |
| ------------ | ------------------ | ----------------------------: | -----------------------: |
| Node 26.14.0 | 12 binary answers  |             144,744 → 137,784 |          651.34 → 660.98 |
| Node 26.14.0 | 64 binary answers  |             131,208 → 108,176 |          858.77 → 782.24 |
| Node 26.14.0 | 64 named reads     |              117,792 → 74,368 |          784.48 → 780.37 |
| Node 26.14.0 | 8 concurrent gates |             478,088 → 478,040 |          115.27 → 111.03 |
| Bun 1.5.0    | 12 binary answers  |             142,899 → 174,687 |            32.91 → 28.50 |
| Bun 1.5.0    | 64 binary answers  |             156,276 → 154,009 |            37.09 → 33.20 |
| Bun 1.5.0    | 64 named reads     |              138,879 → 86,595 |            45.83 → 39.41 |
| Bun 1.5.0    | 8 concurrent gates |             409,973 → 412,253 |              7.42 → 6.96 |

Retained bytes measure growth in process heap after collection between
the first check and a later check while pending branches are still live.
The 12-answer search samples at run 2,048 and finishes all 4,096 runs.
The other searches sample at run 1,000 and verify that the search returns
`Limit`. These snapshots include runtime noise and can miss the peak.

The named search retained about 37% less on both runtimes. The shorter
binary search on Bun finished sooner but retained about 31 KiB more.
Node's short binary heap samples varied enough that one baseline delta
was negative. Treat that row as inconclusive.

When changing one answer leaves all subsequent options intact, Yeet can
keep the parent path and just the selected label. Releasing a gate often
changes which gates remain, so fewer decisions can be shared. The
[reference search](../src/schedule-search.test.ts) checks complete paths
and enabled sets against an independent depth-first traversal.

### Shrinking cost

The last three rows of `bench/schedules.mts` count extra runs after a
failure. Seed 12 selects 26 non-default answers among 64 binary choices.
Node 26.14.0 and Bun 1.5.0 gave the same counts with this fixture on
`17c9c18` and with grouped deletion.

| What preserves the failure         | Single edits | Grouped edits |
| ---------------------------------- | -----------: | ------------: |
| Any answers                        |           26 |             1 |
| The third answer stays non-default |           51 |            13 |
| All 26 stay non-default            |           26 |            53 |

When every answer matters, the extra group probes spend more of the
same `maxShrinks` budget. A differential check also replays the second
program for each completed trial. These counts exclude the original
search and optional passing contrasts.

## Diagnostics under load

Run `bun run bench:diagnostics` to compare the same jobs with tracing off
and on. The [fixture](../bench/diagnostics.mts) warms up 100 jobs and times
1,000 per case. Each cell gives **p50 / p95 / p99 in microseconds**.
The median describes a typical job. Look at p99 for the slowest few calls,
where scheduling and garbage collection can dominate a single run.

| Runtime     | Workload      |             Off |            Traced |
| ----------- | ------------- | --------------: | ----------------: |
| Node 26.8.1 | Burst         |   34 / 80 / 113 |    58 / 132 / 241 |
| Node 26.8.1 | Slow consumer | 238 / 292 / 481 | 290 / 482 / 1,102 |
| Node 26.8.1 | Cancel        |   25 / 69 / 136 |    57 / 119 / 212 |
| Bun 1.4.5   | Burst         |   28 / 46 / 316 |     47 / 68 / 361 |
| Bun 1.4.5   | Slow consumer |   45 / 65 / 304 |     63 / 80 / 349 |
| Bun 1.4.5   | Cancel        |    22 / 40 / 50 |     42 / 69 / 368 |

- **Burst** launches and joins 64 immediate children with `forkAll`.
- **Slow consumer** drains 64 items with eight workers. The reader pauses
  one event-loop turn after every four results.
- **Cancel** times parent abort through joined shutdown of 64 waiting forks.
  It excludes launch and checks that every abort listener ran.

Timing excludes snapshot inspection and formatting. The separate allocation
measurement includes setup, assertions and the final snapshot. On Node 26.8.1 the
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

| Workers | Events retained |  Node 26.8.1 |    Bun 1.4.5 |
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
interpreter and verifies the total. Local aliases hide selected calls.
A block-bodied handler isolates the producer rewrite from the final
[guard inlining step](optimizer.md#recovering-a-payment).

```sh
node bench/recovery.mts
bun bench/recovery.mts
node bench/decisions.mts
bun bench/decisions.mts
```

Times here and in the next table are median nanoseconds per operation.
Each of five processes reports the median of 15 samples after four warmups.
The tables show the median of those five reports. Each credit sample
contains 60,000 operations. Lower is faster.

| Stage                          | Node 26.14.0 | Bun 1.5.0 |
| ------------------------------ | -----------: | --------: |
| Interpreter                    |        352.2 |     131.3 |
| Generator lowering only        |         36.1 |      30.7 |
| Add static dispatch            |         27.5 |      28.4 |
| Inline the credit producer     |         23.9 |      24.9 |
| Inline the guarded handler too |         19.3 |      14.0 |

Generator lowering accounts for most of the difference. Removing the
remaining handler and guard calls saved another 4.6 ns on Node and
10.9 ns on Bun. [The whole ferry](nightmare-ferry.md) also pays for
streaming, scheduling, cancellation and cleanup.

### Which calls are worth rewriting?

The [decision fixture](../bench/decisions.mts) compares source forms
directly, without the plugin. Each sample checks the sum of 120,000
decisions or joins, or 5,000 sequentially awaited scopes.

| Source form                              | Node 26.14.0 | Bun 1.5.0 |
| ---------------------------------------- | -----------: | --------: |
| `match` on alternating outcomes          |          5.0 |       3.2 |
| Direct branch                            |          3.3 |       2.1 |
| `all([right(i), right(i + 1)])`          |         24.2 |      22.6 |
| `right([i, i + 1])`                      |          8.8 |       6.5 |
| Scope with a single generator delegation |        949.4 |     440.5 |
| Scope with a direct callback             |        454.4 |     201.4 |

The [tuple rewrite](optimizer.md#joining-known-successes) removes two
temporary successes and the input array. The small gap for `match` leaves
little room to pay for extra generated code. For a scope doing one thing,
[return the outcome directly](concurrency.md#start-a-scope) when possible.
A generator introduces suspension points where cancellation can arrive,
so the plugin keeps that choice in the caller’s hands.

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

## Synchronous outcome sequences

Run `node bench/core.mts --sequences` and `bun bench/core.mts --sequences`.
The [fixture](../bench/core.mts) starts with 32 existing outcomes.
`firstOf` sees two misses and a hit. `collect` partitions the entire input.
The iterator column passes `rows.values()`. The generator column passes
a fresh generator factory forwarding the array via `yield* rows`.
Rates are millions of calls per second, medians of seven samples after
three warmups, with the optimizer off.

| Runtime      | Operation | Array | Iterator | Generator |
| ------------ | --------- | ----: | -------: | --------: |
| Node 26.14.0 | `firstOf` |  45.0 |     28.1 |      14.9 |
| Node 26.14.0 | `collect` |   4.8 |      3.2 |       1.8 |
| Bun 1.5.0    | `firstOf` |  78.6 |     62.2 |      17.9 |
| Bun 1.5.0    | `collect` |   7.4 |      9.6 |       2.9 |

These numbers measure consumption alone. Building an array by calling
every lookup would make the archive run even on a cache hit. Use a
[lazy iterator](composition.md#ordered-fallback-with-firstof) to skip work.

## Consumer type checking

Run `bun run bench:types` to build Yeet and type-check generated consumers
through the public exports. The [script](../scripts/bench-types.ts) writes
compiler and machine details, type instantiations and timing samples to
`bench-results.types.json`. Compare the same compiler and union sizes when
investigating slow editor feedback.

The counts below come from separate changes. See [delegated payloads](#delegated-payloads)
for a later run of the same compiler at width 256.

The `first` fixture shares a speculative acquisition between two consumers.
Each candidate fails with the same tag and a distinct literal ID. The
checker verifies the ID at every position in `AllFailed.errors`. TypeScript
7.1.2 used 3,120 / 6,864 / 21,840 / 41,808 instantiations at widths
8 / 32 / 128 / 256, with median check times of 2 / 3 / 12 / 39 ms.

The `shared` fixture spawns children with one repeated error tag. The
`graph` fixture opens a named set of services backed by a shared database
with typed cleanup, then joins a recovery and a replica search. The checker
must verify each service value, each corresponding open error and both
slots of the aggregate failure.

TypeScript 7.1.2 reported these instantiation counts at size 256. The
baseline uses the same fixtures against `6dd4623`.

| Fixture  | Baseline | Updated |
| -------- | -------: | ------: |
| `either` |   11,105 |  10,666 |
| `scoped` |   18,201 |  17,685 |
| `spawn`  |   54,241 |  43,847 |
| `shared` |   31,792 |  21,908 |
| `graph`  |   62,946 |  62,658 |

The checker can read errors directly from yielded outcomes and skip
promise analysis for synchronous child failures. The largest savings are
in repeated spawns. Median graph check time went from 17 to 19 ms and
distinct-tag spawns from 202 to 193 ms. The timing ranges overlap, so
these counts alone do not establish an editor latency improvement.

The generator return checks add 817 instantiations to the 256-service
graph compared with `138e7d1`. Checking every child as a possible generator
also raised the distinct-tag spawn count from 44,008 to 50,456. A separate
signature for synchronous outcome tasks brought it back to 43,847.

### Recovering a batch with a retry policy

The `policy` fixture in [the consumer benchmark](../scripts/bench-types.ts)
gives each worker its own `Busy` tag and a shared cache miss. The worker
recovers a miss as `"empty"`. The parent joins the named workers and retries
with one delay handler per remaining tag. Each handler must see its own
worker ID and each successful slot must keep its literal value.

At 256 workers, TypeScript 7.1.2 reported the following results using the
same fixture against the built declarations. Times are medians of five
checks after one warmup.

| Handler lookup                                |   Types | Instantiations | Check time |
| --------------------------------------------- | ------: | -------------: | ---------: |
| Intersect the whole union per tag (`6f97864`) | 114,274 |        293,458 |     111 ms |
| Index the closed union by tag                 |  47,591 |        306,065 |      65 ms |

Indexing creates fewer distinct types at the cost of more generic
instantiations. If a failure has an open `string` tag, the handler still
has to consider that failure. Several workers can also share the same tag.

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
