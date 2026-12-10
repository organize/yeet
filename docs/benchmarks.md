[← README](../README.md) · [Documentation](./README.md)

# Benchmarks

The overhead suite runs equivalent fixtures as plain JavaScript with
`try`/`throw`/`catch`, with the installed `better-result`, through yeet's normal
generator runtime, and through source transformed by yeet's unplugin. Stream
rows compare a small manual NDJSON parser with yeet's full stream helper before
and after lowering.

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

## Read With Appropriate Suspicion

These are microbenchmarks. Runtime version, CPU state, warmup, garbage
collection, and an ill-timed scheduler pause can move them around. Compare
shapes and orders of magnitude, inspect RME in the JSON report, and rerun the
suite on the machine that matters to you.

The transform is always optional. Unsupported syntax bails out to the runtime,
so a missing optimization is a performance result, not a semantic change.

---

[← Documentation](./README.md)
