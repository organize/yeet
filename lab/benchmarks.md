[Lab](README.md)

# Benchmarks

**Compare results within a table.** These local measurements span several
Yeet revisions, runtime versions and batch sizes. Even a repeated fixture
name like `lease` can refer to a different experiment. Arrows read
**before → after** on the same runtime. A slash separates measurements
in the order named above the table.

| What are you investigating?        | Where to start                                      | What to compare                                            |
| ---------------------------------- | --------------------------------------------------- | ---------------------------------------------------------- |
| Returning to synchronous handoffs  | [Coroutine handoffs](#coroutine-handoffs)           | Compare a ready pair, cache misses and forced suspension   |
| Choosing how to exchange replies   | [Coroutine alternatives](#coroutine-alternatives)   | Compare seven ways to complete 32 round trips              |
| Reducing the cost of typed ports   | [Compact rendezvous](#compact-rendezvous)           | Compare generator helpers and one-shot iterators           |
| Keeping a service open             | [Conversation lifetimes](#conversation-lifetimes)   | Track peer generators and reels across 2,048 exchanges     |
| Deciding when to acknowledge       | [The archive contract](#the-archive-contract)       | Compare a complete print with two ownership choices        |
| Coordinating independent operators | [The last connection](#the-last-connection)         | Compare a neutral loop and paired ports on one journey     |
| Borrowing a second buffer          | [The map without colours](#the-map-without-colours) | Compare a callback and a reverse transfer                  |
| Sending a reply to a generator     | [Passport office](#passport-office)                 | Compare native calls, forks and two reply drivers          |
| Forks and microtasks               | [Fork suspension](#fork-suspension)                 | Count promises, compare delivery and race a shorter cursor |

Run commands from the repository root after installing dependencies.
V8 allocation counts include objects that have already been collected.
Retention measurements use samples after garbage collection.

## Passport office

**Keep the direct forks for this job.** On a successful visit the async
reply driver allocated 7,449 more V8 bytes and took 19 more microtask ticks
than direct Yeet calls. Making the producer synchronous reduced the
difference to 3,255 bytes and five ticks. Both children still ran
asynchronously. See [the decision](nightmare-passport.md#is-a-new-operation-worth-it).

Each [visit](nightmare-passport.mts) prints a stamp, flushes
the printer and, on success, pays the invoice. In the second workload
printing returns `Busy` and flushing fails with `Jam`. All four routes
return both failures and skip payment. Before measurement the example
checks the exits and the event logs, including 26 schedules with cancellation.

| Visit      | Implementation | Node ns | Bun ns | V8 bytes | Node promises | Ticks on both |
| ---------- | -------------- | ------: | -----: | -------: | ------------: | ------------: |
| Success    | Handwritten JS |     169 |    110 |    1,304 |             8 |             4 |
| Success    | Direct forks   |   3,222 |  2,204 |   14,544 |            50 |            26 |
| Success    | Sync producer  |   3,842 |  2,416 |   17,799 |            59 |            31 |
| Success    | Async producer |   4,434 |  3,054 |   21,993 |            84 |            45 |
| Busy + jam | Handwritten JS |     109 |     84 |    1,236 |             6 |             3 |
| Busy + jam | Direct forks   |   3,189 |  1,906 |   13,398 |            49 |            28 |
| Busy + jam | Sync producer  |   3,810 |  2,296 |   16,043 |            58 |            33 |
| Busy + jam | Async producer |   3,872 |  2,694 |   18,268 |            71 |            40 |

The handwritten function uses `try/finally`, checks the signal and builds
plain tagged results for the modeled failures. It assumes resolving gates,
one printer and no concurrent work. It has no general child scheduler or
defect handling. **Compare the three Yeet rows to isolate the driver cost.**
They share the same child tasks and typed release. The reply drivers also
acquire a cursor, check reply identity and drain it on shutdown.

The [probe](measure.ts) queues a microtask before starting one
visit and requeues it until the caller resumes. A tick counts one chance
for that probe to run, including the caller's final await. Six probes per
case agreed. This measures observable waiting with immediately resolving
gates. It does not count event loop turns or individual `await` expressions.
A separate Node run counts `PROMISE` initializations with `async_hooks`.
Neither probe runs inside a timed batch.

### Checking the same two questions

The [type benchmark](../scripts/bench-types.ts) extracts each implementation
from the example into a separate consumer. It checks both successful values,
the failure tags and the cleanup causes. The handwritten case includes its
TypeScript annotations and no library import. The three Yeet consumers use
the built declarations. Each reply case includes the local protocol.

| Consumer       | Types | Instantiations | Median check |  Range |
| -------------- | ----: | -------------: | -----------: | -----: |
| Handwritten    |   219 |             12 |         1 ms | 0–1 ms |
| Direct forks   | 1,944 |          4,135 |         2 ms | 2–3 ms |
| Sync producer  | 2,211 |          4,843 |         3 ms | 2–3 ms |
| Async producer | 2,256 |          5,035 |         3 ms | 3–4 ms |

TypeScript 7.1.2 instantiated 708 more types for synchronous replies and
900 more for asynchronous replies than for direct calls. The check times
are near the timer's reporting precision. These two questions tell us
little about editor latency or how a much wider protocol would scale.

### Reproduce the passport measurements

```sh
node lab/nightmare-passport.mts --bench
bun lab/nightmare-passport.mts --bench
node lab/nightmare-passport.mts --bench --promises
bun run build
node scripts/bench-types.ts --passport
```

Local results used an Apple M5, macOS arm64, Node 26.15.1 and Bun 1.5.0.
For each runtime take the median of five fresh processes, appending
`--reverse` to the timing commands on runs two and four. Each process
discards three warmup batches and reports the median of seven batches of
4,096 visits. Each visit includes a fresh event log. The signal and gate
function are reused. The allocation counter covers cumulative V8 bytes,
including collected objects. The Node promise run uses one batch per case
after warmup. Bun reports time and ticks.

The compiler runs single-threaded in a fresh process for each sample.
The focused command discards one pass and records five in
`bench-results.passport.types.json`. These cases run only with `--passport`.

## Coroutine handoffs

**One real wait costs one resumption, regardless of how many ready
messages follow.** The [C2 driver](coroutines.md#c2--wait-only-on-a-miss)
finishes 64 ready handoffs synchronously. With one wait in the middle,
it needs two ticks including the caller's final await. Forcing a tick
after every handoff takes 66 ticks for the same exchange.

One operation is 32 demand/receipt round trips. Both peers return 32.
C1 runs a synchronous server. C2 checks for cache misses and only pauses
on a miss. The forced control runs the C2 peers and additionally awaits
one shared fulfilled promise after each handoff. The first table uses a
pre-existing fulfilled promise for each miss. This isolates driver cost
from producer allocation and I/O latency.

| Driver | Misses | Node promises | Ticks on both | V8 bytes | Node ns | Bun ns |
| ------ | -----: | ------------: | ------------: | -------: | ------: | -----: |
| C1     |      0 |             0 |             0 |   37,575 |   7,039 |  4,070 |
| C2     |      0 |             0 |             0 |   37,857 |   7,704 |  4,338 |
| Forced |      0 |            66 |            65 |   41,599 |   9,388 |  5,413 |
| C2     |      1 |             3 |             2 |   38,674 |   8,017 |  4,380 |
| Forced |      1 |            67 |            66 |   41,746 |   9,600 |  5,282 |
| C2     |      4 |             6 |             5 |   39,138 |   8,242 |  4,433 |
| Forced |      4 |            70 |            69 |   42,212 |   9,743 |  5,488 |
| C2     |     32 |            34 |            33 |   43,404 |  10,591 |  5,467 |
| Forced |     32 |            98 |            97 |   46,464 |  12,201 |  6,927 |

For **N > 0** misses the hybrid run measured **N + 2** promise
initializations and **N + 1** ticks. One async frame takes over both
participants on the first miss. It runs the whole synchronous suffix
in the continuation that received the answer. When a producer creates
a fresh fulfilled promise per miss the count grows to **2N + 2**.
The number of ticks stays the same.

| C2 variant                         | Misses | Node promises | Ticks on both | V8 bytes | Node ns | Bun ns |
| ---------------------------------- | -----: | ------------: | ------------: | -------: | ------: | -----: |
| Fresh promise                      |      1 |             4 |             2 |   38,726 |   8,088 |  4,417 |
| Fresh promise                      |      4 |            10 |             5 |   39,327 |   8,213 |  4,378 |
| Fresh promise                      |     32 |            66 |            33 |   44,927 |  10,904 |  5,808 |
| Separate generator, shared promise |     32 |            34 |            33 |   49,804 |  11,304 |  5,879 |

The last row delegates each wait to a fresh generator. Compare it with
the 32-miss C2 row above. Making the pause its own iterator and reusing
the completion record saved **200 bytes per wait** on this run. Both
versions resume on the same ticks. C1 remains cheaper for an entirely
synchronous conversation.

### Reproduce the handoff measurements

```sh
node lab/rendezvous.mts --bench
bun lab/rendezvous.mts --bench
node lab/rendezvous.mts --bench --promises
```

The [fixture](rendezvous.mts) checks the results before
timing. It also checks two externally resolved gates and a real file
read outside the timed batches. Those tests check ordering. A real I/O
delay can last arbitrarily long.

The [probe](measure.ts) skips the caller await for an immediate
tuple. For promises it counts opportunities for a queued microtask to
run through the caller's resumption. Node counts `PROMISE` initializations
in a separate run, rounded to two decimals per operation. V8 bytes count
all JS allocations, including collected objects. The local runs used
Node 26.15.1 and Bun 1.5.0 on an Apple M5. Take the median of five fresh
processes per engine, adding `--reverse` on runs two and four. Each process
warms up three batches and takes the median of seven batches of 4,096
exchanges. The promise probe measures one batch after warmup.

## Coroutine alternatives

**A single iterator matched C2 on suspension and used 34,153 fewer
V8 bytes per ready exchange.** If the whole exchange needs one owner,
running the callback loop in one Yeet child took six ticks. Giving
every request its own child took 100. See the [API decision](coroutines.md#c4--does-yeet-need-a-coroutine-operation).

The [C4 comparison](rendezvous.mts) uses the C2 workload.
The printer starts at zero. Each demand is a number. The scanner adds
one and sends back a receipt whose `read` field becomes the next demand.
The printer returns its last reading and the scanner returns the count
served. Each row measures **one complete exchange of 32 round trips**.
The single miss falls on request 16. All misses use a shared, already
fulfilled promise, so the results exclude I/O latency.

| Misses | Implementation      | Node promises | Ticks on both | V8 bytes | Node ns | Bun ns |
| -----: | ------------------- | ------------: | ------------: | -------: | ------: | -----: |
|      0 | Callback            |             0 |             0 |    1,570 |      95 |     86 |
|      0 | Iterator            |             0 |             0 |    3,592 |     874 |    418 |
|      0 | C2 ports            |             0 |             0 |   37,745 |   7,429 |  4,038 |
|      0 | Promise per request |            66 |            33 |   10,439 |     869 |    935 |
|      0 | Async generator     |           134 |            67 |   13,210 |   2,088 |  1,507 |
|      0 | Fork per request    |           199 |           100 |   63,548 |  14,917 | 10,379 |
|      0 | One fork            |            11 |             6 |    4,101 |     997 |    669 |
|      1 | Callback            |             3 |             2 |    1,046 |     158 |    123 |
|      1 | Iterator            |             3 |             2 |    4,026 |     821 |    479 |
|      1 | C2 ports            |             3 |             2 |   38,690 |   8,059 |  4,190 |
|      1 | Promise per request |            67 |            34 |   10,628 |     947 |    992 |
|      1 | Async generator     |           135 |            68 |   13,269 |   2,103 |  1,491 |
|      1 | Fork per request    |           199 |           101 |   63,662 |  15,078 | 10,167 |
|      1 | One fork            |            13 |             8 |    4,510 |   1,026 |    668 |
|     32 | Callback            |            34 |            33 |    2,405 |     670 |    539 |
|     32 | Iterator            |            34 |            33 |    5,529 |   1,422 |    906 |
|     32 | C2 ports            |            34 |            33 |   43,407 |  10,067 |  5,303 |
|     32 | Promise per request |            98 |            65 |   16,835 |   1,769 |  1,257 |
|     32 | Async generator     |           166 |            99 |   14,744 |   2,754 |  1,827 |
|     32 | Fork per request    |           199 |           132 |   66,878 |  15,752 | 10,583 |
|     32 | One fork            |            44 |            39 |    6,003 |   1,582 |  1,121 |

The ready callback was sensitive to run order. Its five allocation
samples ranged from 570 to 1,602 bytes. The one-miss median falls inside
that range, so these runs cannot establish a saving from adding a wait.

### What each exchange buys

- The callback calls a local receiver. The iterator suspends the printer
  at `yield` and sends a receipt through `next`. Both let one loop drive
  the scanner. C2 runs two independent generators with checked offers,
  tickets, nested `yield*` and cleanup. All three return synchronously
  on hits and use one async loop after the first miss.
- The promise version awaits an async request on every iteration.
  The async generator version awaits the first pull and each subsequent
  `next(receipt)`. Both pay for suspension even on a hit.
- Each Yeet run opens one scope. One version joins a fresh child per
  request. The other returns a single fork running the callback loop.
  The first has a separate lifetime per reply. The second can only
  join the entire conversation. On a miss the per-request child
  returns a promise from `then` in place of its immediate `Right`.
  The task runner already awaits either result. The promise count stayed
  at 199 even as the tick count rose by one per miss.

Outside timing, a pending read and two different deltas produce
`[9, 6]`. The checks catch swapped totals, ignored replies and unwanted
loads. A rejected read stops every driver and preserves the original
cause. The timed paths only measure success. Use the [C3 Nightmare](nightmare-ministry.md)
to compare simultaneous waits, cancellation and failing cleanup.

### Type checking the exchange

| Implementation      | Types | Instantiations | Median check |  Range |
| ------------------- | ----: | -------------: | -----------: | -----: |
| Callback            |   159 |             28 |         0 ms | 0–0 ms |
| Iterator            |   231 |             66 |         0 ms | 0–1 ms |
| C2 ports            | 2,439 |          4,902 |         2 ms | 2–2 ms |
| Promise per request |   147 |             23 |         0 ms | 0–0 ms |
| Async generator     |   231 |             63 |         0 ms | 0–0 ms |
| Fork per request    | 1,120 |          2,068 |         1 ms | 1–1 ms |
| One fork            | 2,302 |          4,828 |         2 ms | 2–2 ms |

The [compiler fixture](../scripts/bench-types.ts) extracts each actual
implementation, including the local protocol for C2 and the callback for
one fork. Only the two fork cases import Yeet's built declarations. Each
consumer checks its awaited result in both directions against
`readonly [number, number]` or a Yeet `Exit` of that pair. The checker
sees a loop, so these counts do not multiply by 32. The C2 row includes
checking the driver itself. It cannot predict the cost of consuming a
hypothetical published declaration. Zero milliseconds is below the
compiler's reporting precision.

### Reproduce the comparison

```sh
node lab/rendezvous.mts --compare --bench
bun lab/rendezvous.mts --compare --bench
node lab/rendezvous.mts --compare --bench --promises
bun run build
node scripts/bench-types.ts --exchange
```

The [same probe](measure.ts) counts cumulative V8 allocation
and opportunities for a queued microtask to run through the caller's
resumption. Six tick probes per case agreed on both engines. Node
counts `PROMISE` initializations separately with `async_hooks`. Take
the median of five fresh processes per engine, adding `--reverse` on
runs two and four. Each process warms up three batches, then measures
seven batches of 4,096 exchanges or one batch for the promise probe.
The local runs used Node 26.15.1 and Bun 1.5.0 on an Apple M5, macOS arm64.

TypeScript 7.1.2 ran single-threaded in fresh processes. The focused
command discards one pass and records five in
`bench-results.exchange.types.json`. The focused run includes
these seven cases and the [C5 variant](#compact-rendezvous). C5 changed
the shared driver types, so use the next table for current checker counts.
CI also runs `--compare` without timing on both engines.

## Compact rendezvous

**C5 cut ready allocation by 75% and kept every measured suspension
count.** The remaining gap to one iterator is 5,925 V8 bytes per
32 round trips, about 93 bytes per handoff. Ready timings for the two
typed drivers were close. There is no consistent speedup across engines
and miss rates.

The [same peers](rendezvous.mts) run with either generator
helpers or [one-shot iterators](coroutines.md#c5--one-object-for-four-roles).
Both drivers keep fresh offers and receipts. Both check identity,
resume the receiver first, close both peers and move the cleanup stack
on the first wait. The ordinary iterator only suspends the printer.

| Misses | Implementation  | Node promises | Ticks on both | V8 bytes | Node ns | Bun ns |
| -----: | --------------- | ------------: | ------------: | -------: | ------: | -----: |
|      0 | Iterator        |             0 |             0 |    3,616 |     788 |    417 |
|      0 | Generator ports |             0 |             0 |   37,711 |   7,632 |  4,465 |
|      0 | Compact ports   |             0 |             0 |    9,541 |   7,567 |  4,443 |
|      1 | Iterator        |             3 |             2 |    4,044 |     922 |    497 |
|      1 | Generator ports |             3 |             2 |   38,648 |   8,510 |  4,454 |
|      1 | Compact ports   |             3 |             2 |   10,480 |   7,520 |  4,803 |
|     32 | Iterator        |            34 |            33 |    5,532 |   1,517 |    920 |
|     32 | Generator ports |            34 |            33 |   43,117 |  10,430 |  5,940 |
|     32 | Compact ports   |            34 |            33 |   14,939 |  11,020 |  5,965 |

### Separating driver types from iteration costs

| Implementation                       | Types | Instantiations | Median check |  Range |
| ------------------------------------ | ----: | -------------: | -----------: | -----: |
| Iterator                             |   231 |             66 |         0 ms | 0–0 ms |
| Generator ports with C5 driver types |   804 |            900 |         1 ms | 1–1 ms |
| Compact ports with C5 driver types   |   948 |          1,138 |         2 ms | 1–2 ms |

The [original C4 fixture](#type-checking-the-exchange) used 4,902
instantiations for the generator ports. Narrowing the peer interface,
comparing the two protocols directly and separating the wait from its
iterator brought that to 900. Checking the compact iterators adds 238.
The best allocation result therefore costs more to check than the
revised generator implementation. The compact program still takes
about 17 times the instantiations of the one-iterator program.

The [type benchmark](../scripts/bench-types.ts) selects one factory
before checking the peers. Each row includes the local implementation
and an exact check on the resulting pair. Check times are near the
compiler's reporting precision.

### Reproduce C5

```sh
node lab/rendezvous.mts --compare --bench
node lab/rendezvous.mts --compare --bench --compact
bun lab/rendezvous.mts --compare --bench
bun lab/rendezvous.mts --compare --bench --compact
node lab/rendezvous.mts --compare --bench --promises
node lab/rendezvous.mts --compare --bench --promises --compact
bun run build
node scripts/bench-types.ts --exchange
```

Use the [C4 sampling procedure](#reproduce-the-comparison) for each
factory in a fresh process. The iterator row comes from the compact
run. The engines, machine, compiler, miss positions and fulfilled
promise are the same as in C4. Without `--bench`, CI checks both
factories on Node and Bun, including two live offers on the same port,
a repeated acknowledgement, an interrupted send and a failed release.

## Conversation lifetimes

The [C9 driver](coroutines.md#c9--how-long-does-a-conversation-live)
counts actual opens, peer finalizers, releases and joins. It also keeps
weak references to both peer generators, each acquired reel object
and each distinct acquiring signal. Four batches of 512 exchanges run
under one service scope per route.

```sh
node --expose-gc lab/rendezvous.mts --compare --operations --lifetime
node --expose-gc lab/rendezvous.mts --compare --operations --lifetime --compact
bun lab/rendezvous.mts --compare --operations --lifetime
bun lab/rendezvous.mts --compare --operations --lifetime --compact
```

Each command ran in three fresh processes on Node 26.15.1 or Bun 1.5.0.
All twelve runs gave these counts after 2,048 exchanges, before the
service closed. Each row uses the same two handoffs and reel acquisition.

| Route                      | Live peer generators | Live reels | Live acquiring signals | Peak open reels |
| -------------------------- | -------------------: | ---------: | ---------------------: | --------------: |
| C8 direct                  |                4,096 |      2,048 |                      1 |           2,048 |
| Clear the cursor slot only |                4,096 |      2,048 |                      1 |           2,048 |
| C9 direct                  |                    0 |      2,048 |                      1 |           2,048 |
| C8 joined child            |                    0 |          0 |                      0 |               1 |
| C9 joined child            |                    0 |          0 |                      0 |               1 |

Every route closed two peers per exchange and released all 2,048
reels by service exit. A direct run sampled zero peers and zero reels
after the service joined. Bun still showed the service signal in that
first sample. It disappeared in the later sample after the race runs.

The interruption probe stops a race loser in a gated release. Both
drivers kept the reel and its acquiring signal alive. C8 still showed
two closed generators there. C9 showed zero. After that first join
all three counts were zero. After 128 interruptions, neither driver
showed a live peer or reel. Bun sometimes showed one acquiring signal
until the service closed.

The [probe](rendezvous.mts) crosses a `setImmediate`
boundary before each of three requested collections per sample.
Constructing or reading a `WeakRef` can keep its target alive for the
current job. Collection timing is engine dependent. The assertions
check deterministic lifetimes and failures. Weak counts are observations
and do not measure retained bytes. Running Node without `--expose-gc`
skips the weak samples and keeps the lifetime checks.

## The archive contract

**The local synchronous check kept the paired driver's receipt order.**
The ordinary async generator passed the named schedules but let a
queued cancellation run before acknowledgement. See the [C11 contract
review](coroutines.md#c11--what-earns-a-public-contract) for that test.
The cost comparison below measures a successful print with no cancellation.

One job acquires the press, copies and detaches the negative, requests
a seal, checks the seal and proof, prints, then joins both releases.
With a child the archive closes before proof inspection. With a shared
owner it closes after the print. The stamp and both releases use the
same fulfilled promise in place of external I/O.

| Archive owner | Implementation            | Node promises | Ticks on both | V8 bytes per job |
| ------------- | ------------------------- | ------------: | ------------: | ---------------: |
| Shared        | Ordinary async delegation |            50 |            29 |           17,164 |
| Shared        | Local `Either` check      |            44 |            25 |           16,323 |
| Shared        | Receiver callbacks        |            56 |            33 |           18,965 |
| Shared        | Paired peers              |           104 |            57 |           75,706 |
| Child         | Ordinary async delegation |            62 |            35 |           21,134 |
| Child         | Local `Either` check      |            56 |            31 |           20,269 |
| Child         | Receiver callbacks        |            68 |            39 |           22,974 |
| Child         | Paired peers              |           100 |            55 |           76,986 |

The [fixture](rendezvous.mts) includes setup, event logging,
closure checks and conversion of the exit to data. Paired jobs construct
two fresh dialogues with compact ports, register four peer frames and
check their finalizers. These are whole jobs. Dividing by four would
misstate the cost of a single receipt. The callback version acknowledges
before delegating a successful outcome, so that later suspension still
appears in the count.

```sh
node lab/rendezvous.mts --contract --compact --bench
node lab/rendezvous.mts --contract --compact --bench --reverse
node lab/rendezvous.mts --contract --compact --bench --promises
bun lab/rendezvous.mts --contract --compact --bench
```

The [probe](measure.ts) warms up three batches of 4,096 jobs
and takes the median of seven more. V8 bytes are the median across
three fresh Node 26.15.1 processes, reversing route order on the
second run. A separate Node run counts promise initializations with
`async_hooks`. Six microtask probes per route agreed on Node and
Bun 1.5.0. The count includes the caller resuming.

## The last connection

One [evacuation plan](nightmare-connection.md) starts with the railway,
delivers nine borrowed updates, loads both timetables and joins both
releases. The two versions use the same planners, event logging,
scope and fulfilled gates. The paired version opens a fresh dialogue
with compact ports, registers both peer frames and sends the turn
markers over the same ports as the loans.

| Implementation                 | Node promises | Ticks on both | V8 bytes per plan |
| ------------------------------ | ------------: | ------------: | ----------------: |
| Native iterators in one scope  |            39 |            23 |            33,228 |
| Paired rendezvous in one scope |            59 |            34 |            61,636 |

The [probe](measure.ts) uses the same batches and three-process
median as [the archive](#the-archive-contract), on Node 26.15.1 and
Bun 1.5.0. Promise counts come from a separate Node run. The tick
count includes the caller resuming. These numbers include setup and
teardown. They cannot isolate the cost of a single transfer.

```sh
node lab/rendezvous.mts --dispatch --compact --bench
node lab/rendezvous.mts --dispatch --compact --bench --reverse
node lab/rendezvous.mts --dispatch --compact --bench --promises
bun lab/rendezvous.mts --dispatch --compact --bench
```

## The map without colours

The [map printer](nightmare-palette.md) reads three pixels, makes two
palette requests, prints once and joins a clean release. Both versions
include the same scope, cache, event log, detachment of all three
buffers and fulfilled gates. The paired run also creates compact ports
and sends explicit completion messages.

| Implementation    | Node promises | Ticks on both | V8 bytes per tile |
| ----------------- | ------------: | ------------: | ----------------: |
| Callback          |            33 |            19 |            16,382 |
| Paired rendezvous |            49 |            28 |            49,793 |

These are whole jobs on Node 26.15.1 and Bun 1.5.0, using the
[same measurement procedure](#the-archive-contract) as the archive.
The byte count is the median across three fresh Node processes.
The separate promise probe includes the caller's await.

```sh
node lab/rendezvous.mts --palette --compact --bench
node lab/rendezvous.mts --palette --compact --bench --reverse
node lab/rendezvous.mts --palette --compact --bench --promises
bun lab/rendezvous.mts --palette --compact --bench
```

## Fork suspension

**When the child's exit is the whole answer, return the handle directly.**
For an immediate success, `scoped(s => s.fork(task))` saved six promise
initializations and three ticks compared with a generator whose only
statement was `return yield* s.fork(task)`. On refusal it saved eleven
initializations and seven ticks. Both forms still start a child.

The [fixture](forks.mts) starts a fresh scope per operation.
The task returns `right(1)` or `left('busy')` synchronously. Each cell
shows **Node promise initializations / ticks**. Node 26.15.1 and Bun
1.5.0 agreed on ticks. The inline row has no child.

| Scope body                                                                  | Success | Refusal |
| --------------------------------------------------------------------------- | ------: | ------: |
| Run the task in the parent                                                  |   6 / 4 |   5 / 3 |
| Return the fork handle                                                      |  10 / 6 |   9 / 5 |
| Return the promise from `join()`                                            |  10 / 6 |   9 / 5 |
| Await `join()` and branch locally in an async function                      |  12 / 7 |  11 / 6 |
| Delegate the handle in an async generator                                   |  16 / 9 | 20 / 12 |
| Return a handle whose child delegates the task result in an async generator | 19 / 11 | 23 / 13 |

Use `await job.join()` when the caller owns the decision on failure.
A returned handle tells the scope that the fork already tracks interrupted
cleanup. A bare promise loses that information. Equal counts on these
immediate outcomes say nothing about cancellation during a failed release.
Keep delegation where the parent needs to acquire resources or continue
after a successful step. Changing the body can change timing.

### Can the cursor skip a tick?

The [delegation cursor](../src/delegable-promise.ts) awaits the child and
then its successful payload. Even a number crosses that second suspension.
The probe compares one successful pull with a small local iterator over
the same fork. It races each version against a sibling that awaits an
already fulfilled promise zero through sixteen times.

| Cursor                                           | Promises | Ticks | First sibling delay at which the fork wins |
| ------------------------------------------------ | -------: | ----: | -----------------------------------------: |
| Yeet                                             |       16 |     9 |                                          8 |
| Local control awaiting the number                |       17 |     9 |                                          8 |
| Await one shared fulfilled promise               |       16 |     9 |                                          8 |
| Use `Promise.withResolvers` and `queueMicrotask` |       15 |     9 |                                          8 |
| Deliver the number immediately                   |       15 |     8 |                                          7 |

**Seven awaits expose the regression.** Skipping the suspension changes
the winner on both engines. The [regression test](../src/delegable-promise.test.ts)
compares delegation with `yield* await job.join()` across the sweep, so
the test can follow the engine's own ordering.

The queued version also keeps the winning delay. It creates a promise
with `Promise.withResolvers()`, subscribes to `join()` and queues a job to
deliver the iterator result. That buys one fewer promise initialization
than the shared-promise control, but **more allocation**. The two local
iterators used 5,855 and 5,711 V8 bytes respectively in a five-process
Node run. Both handle a single successful number. Neither is a general
replacement for the cursor.

### Keeping the same turns

[The cursor](../src/delegable-promise.ts) and [the scope driver](../src/scope-task.ts)
now await one fulfilled promise when they already have a primitive.
The actual value stays in the caller's frame. Objects and functions still
pass through native `await`, including thenables with stateful getters.
A refusal waits before publishing the `Left`. On an empty `return()`,
`RESUME.then(closed)` produces both the required turn and a fresh result
for that reader. A caller-supplied return value still goes through `await`.

[Scope](../src/scope.ts) also shares the suspension for void releases,
allocates the other method bindings only on demand and binds its abort
listener without a second copy of the parent argument. The deadline
callback now captures its variables only when a timer is requested.
Each child still owns a separate abort listener. Combining listeners
would reorder a callback registered between two forks.

The following compares `67a1512` with these changes using the same
[benchmark](forks.mts). Ticks stayed equal on both engines in
every row. Bytes are cumulative V8 allocations per operation.

| Case                        | Node promises |        V8 bytes | Ticks |       Node ns |        Bun ns |
| --------------------------- | ------------: | --------------: | ----: | ------------: | ------------: |
| Return handle, success      |       11 → 10 |   3,627 → 3,522 |     6 |     996 → 990 |     594 → 566 |
| Return handle, refusal      |         9 → 9 |   3,526 → 3,409 |     5 |     896 → 999 |     569 → 567 |
| Delegate, success           |       17 → 16 |   5,582 → 5,444 |     9 | 1,378 → 1,481 |     818 → 782 |
| Delegate, refusal           |       23 → 20 |   6,400 → 5,909 |    12 | 1,672 → 1,765 |     933 → 889 |
| Start two, delegate both    |       27 → 25 |   8,267 → 8,109 |    12 | 2,113 → 2,184 | 1,254 → 1,207 |
| Two tasks in `forkAll`      |       18 → 18 |   6,414 → 6,347 |     7 | 1,534 → 1,670 | 1,058 → 1,063 |
| Return handle, void release |       27 → 25 |   7,436 → 7,280 |    14 | 1,729 → 1,847 | 1,206 → 1,263 |
| Delegate, failed release    |       40 → 37 | 10,728 → 10,198 |    21 | 2,387 → 2,488 | 1,636 → 1,625 |

**The gain is lower allocation.** Most Node medians were slower in this
run, including about 7% for a successful delegation. Bun timings moved
in both directions. Measure throughput under the actual workload before
assuming that fewer promises will finish sooner.

One further experiment temporarily gave the internal child promise an
own `constructor` with a custom `Symbol.species` while installing the
unread-cleanup observer. Its constructor supplied two no-op callbacks to
the promise executor. Deleting the override before returning the handle
saved one promise initialization in the original direct success case
(11 → 10), but increased allocation from 3,690 to 4,333 bytes in a separate
three-process trial. It also risks hiding observer defects. The runtime
keeps the ordinary observer.

### Reproduce the fork measurements

Use a separate source tree for the baseline. The [order check](fork-order.mts)
loads each runner with its own outcome classes and resources. It compares
**9,504** exits, tick counts and event logs per engine. Six tasks cover
a primitive, refusal, a thenable, successful release, jam and refusal
with jam. Each runs with a direct return, delegation, 17 unread-child
delays and 29 race delays. For each combination it tries no cancellation
and a cancellation pulse at ticks 1 through 32. The comparison covers
those schedules, including the observed winner, release order and
suppressed failures. It cannot prove equivalence for arbitrary user code.

```sh
before=$(mktemp -d)
git archive 67a1512 src | tar -xf - -C "$before"
mkdir "$before/lab"
cp lab/forks.mts lab/measure.ts "$before/lab/"
node lab/fork-order.mts "$before/src/index.ts"
bun lab/fork-order.mts "$before/src/index.ts"

for tree in "$before" .; do
  node "$tree/lab/forks.mts"
  bun "$tree/lab/forks.mts"
  node "$tree/lab/forks.mts" --promises
done
```

These use the [same probes](#passport-office), machines and batch sizes
as the passport office. For timing and bytes take the median of five
fresh processes per tree, alternating which tree runs first. Add
`--reverse` on runs two and four to reverse the workload order. Count
Node `PROMISE` initializations separately. The counts include the
caller's await and round the batch mean to two decimal places. They
measure hook events, which can differ from uninstrumented allocations.
