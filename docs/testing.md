[Guide](README.md) · [Recipes](recipes.md) · [Nightmares](nightmares.md)

# Testing and replay

## Find and replay a race

Two workers each add one to a counter. If they both read zero before
either writes, the final count is one. Put a gate at each read and write
so Yeet can try the different orders. Save this example as `counter.mts`
and run `node counter.mts` or `bun counter.mts`.

```ts
import { ensure, right, scoped } from '@big-time/yeet'
import { formatTrace } from '@big-time/yeet/diagnostics'
import {
  checkSchedules,
  formatFailure,
  schedule,
  type Controls,
} from '@big-time/yeet/testing'

async function counter({ gate, signal }: Controls) {
  let total = 0
  const increment = (name: string) => async () => {
    await gate(`${name} read`)
    const previous = total
    await gate(`${name} write`)
    total = previous + 1
    return right(undefined)
  }

  return scoped(signal, async function* (owner) {
    yield* owner.forkAll([increment('A'), increment('B')])
    return total
  })
}

// counter(controls) → Promise<Exit<never, number>>

const report = await checkSchedules(
  counter,
  (result) => {
    if (result._tag === 'Left') return result
    return ensure(result.value === 2, () => ({
      _tag: 'LostUpdate',
      total: result.value,
    }))
  },
  { maxContrasts: 8 },
)

if (report._tag === 'Left') console.log(formatFailure(report.error))

if (report._tag === 'Left' && report.error._tag === 'Violation') {
  const failure = report.error
  const passing = failure.contrast?.passing
  if (passing) {
    const a = await schedule(counter, { replay: failure, trace: true })
    const b = await schedule(counter, { replay: passing, trace: true })
    if (a._tag === 'Right' && b._tag === 'Right')
      console.log(formatTrace(a.value, b.value))
  }
}
```

The default order runs A then B. In the failing run B reads zero, then
A reads zero before B can write. The check reports `LostUpdate` with
`total: 1`. In the passing comparison B writes before A reads.

Replace the saved read and write with `total += 1` after the write gate,
keeping both gates. All six orders now pass. Replay the old decisions
against the repair to check that specific order again.

A **scenario** is an async function. Each invocation gets a fresh parent
signal, gates, a virtual clock, dependency choices and `abort(reason)`. Create fresh
state inside the scenario. Pass the signal to scoped work to include it in
a trace. To race cancellation against work, start
`const cancel = gate('cancel').then(() => abort('stop'))` alongside it and
await both before returning.

A **check** takes the scenario's outcome and optionally its schedule.
Return an `Either` or a promise of one. A scenario can return a `Left` as
ordinary data, for example when cancellation is expected. Only the check's
`Left` reports a violation. Its error retains the inferred payload along
with the original outcome, run count and a replay object. Save
`JSON.stringify(report.error.replay)` in the violation branch. Only the
decisions need to be serializable.

For gate-only scenarios, `schedule` picks the first enabled gate in lexical order.
Repeated names get occurrence numbers such as `read#1` and `read#2`.
Replay checks the whole enabled set as well as the selected decision.
Without a seed, `checkSchedules` tries the default order, then every
single departure from it, then pairs and so on. It tries earlier decision
points first within each parent path. A departure can be a different gate,
timer or dependency answer. With twelve independent binary choices, the
first 13 runs cover every single change and the first 79 cover every pair.
A bug requiring the last two alternatives may take all 79 runs. The explorer
[shares matching decisions](benchmarks.md#schedule-search) across pending
paths. Larger run budgets can still cost more memory, especially when
different choices enable different work. It returns `Right({ runs })` only after exhausting the
configured search.

| Failure     | Meaning                                                                                         |
| ----------- | ----------------------------------------------------------------------------------------------- |
| `Violation` | The first failing check, with `error`, `outcome`, `runs` and `replay`                           |
| `Diverged`  | A replay or repeated prefix changed at `index`. Compare `expected` with `enabled`.              |
| `Blocked`   | The scenario was still pending with no controlled decision after a host turn.                   |
| `Limit`     | The per-run decision limit was reached (`index`), or more schedules remained after `runs` runs. |
| `Rejected`  | A scenario or check threw or rejected, or a budget was invalid. Inspect `cause`.                |

Use `limit` to bound each run (default 256 decisions). Both `checkSchedules`
and [`compareSchedules`](#compare-two-programs-on-the-same-schedule) accept
`maxRuns` (default 1,000). Use positive safe integers. These bounds
count choices and runs, not elapsed time. On a stopped run the scheduler
signals cancellation and allows a bounded drain of cooperative work.

### Compare a failure with a passing run

Set `maxContrasts` to spend a separate budget on the first violation.
The default is zero. After any shrinking, Yeet keeps the same input and
tries changing one decision, starting at the end so the longest shared
prefix wins. It checks the prefix strictly. After the change it prefers
the earliest original selection still enabled, falling back to the default.
If a detour adds a gate before a retry, the retry can still get its saved
answer. An extra positional `choose` can renumber later positional answers.
[Named reads](#which-printer-jammed) count separately at each site.

The first passing check gives you `contrast.passing`. Its `index` marks
the fork. Pass the whole object to `schedule` as `replay` to trace that
run with its input. Pass both traced runs to `formatTrace` to see the
first difference and the events that follow. Comparing only the snapshots
would leave out the scheduler decisions. [The museum](nightmare-museum.md) shows how comparing
the two orders pinpoints a missing reservation.

Each comparison repeats the scenario and check. Inspect `contrast.runs`
for the cost. With no passing run, `limitReached` means candidates remain
and `stopped` records a scheduling error or defect. Otherwise every
single change tried still failed. Other combinations may still pass.

## Compare two programs on the same schedule

What did a repair change? Here’s the [counter above](#find-and-replay-a-race)
with the increment moved past the write gate. Give `compareSchedules`
the original first. It explores that version and asks the repair to play
each order back, right down to the set of available gates.

```ts
import { compareSchedules } from '@big-time/yeet/testing'

async function repaired({ gate, signal }: Controls) {
  let total = 0
  const increment = (name: string) => async () => {
    await gate(`${name} read`)
    await gate(`${name} write`)
    total += 1
    return right(undefined)
  }
  return scoped(signal, async function* (owner) {
    yield* owner.forkAll([increment('A'), increment('B')])
    return total
  })
}

// repaired(controls) → Promise<Exit<never, number>>

const comparison = await compareSchedules(
  async (controls) => ({ total: await counter(controls) }),
  async (controls) => ({ total: await repaired(controls) }),
  { shrink: true, maxContrasts: 8 },
)

if (comparison._tag === 'Left') {
  const summary = formatFailure(comparison.error)
  // summary: string
  console.log(summary)
}
```

### Read a counterexample

`formatFailure(comparison.error)` prints the evidence Yeet already
collected. No tracing or second trip to the bank required.

```text
Changed:total
  reference  Right(1)
  candidate  Right(2)

Decision 2
  shared     B read#1
  failing    A read#1 → A write#1 → B write#1
  passing    B write#1 → A read#1 → A write#1

run 2 · 4 decisions · 1 shrink trial · 2 contrasts
```

Read across the two rows starting at **decision 2**. In the failing
order, A reads while B still has its pencil in the air. In the passing
order, B writes first. Both versions agree on that schedule. Here a
difference is good news. The repair saved an increment.

The header names the first changed observation. For a log, `index 1`
means the second entry. Long logs show just the entry at that index.
Decision numbers count from one. The footer separates the original
search from the extra trials spent shrinking and looking for a passing
neighbor. `Diverged` means the scheduler couldn’t ask both programs
the same question. Compare the expected and enabled decisions first.

You can also pass the error from `schedule` or `checkSchedules` directly
to `formatFailure`. The summary can include changed values, labels and
rejection messages. Use synthetic data for shared logs. Keep the
[replay](#shrink-a-failing-schedule) for a regression test and use
[`formatTrace`](diagnostics.md#read-a-timeline) for the full timeline.

### Choose what to compare

Return plain records with the most important observation first.
Yeet compares enumerable string keys in `Object.keys` order, starting
with the original, then any extra fields in the candidate. It uses
Node’s deep strict equality for each value. For an ordered log, a
difference also points to the first changed array `index`. Shrinking
keeps the field fixed while the index can move.

Consider a bank that takes the money and loses the reply. Both versions
retry. Both print “paid”. Only one remembered to reuse the payment key.
Compare `{ result, charges, closed }` and `Changed:charges` points at
the second debit. [The bank test](../src/acknowledgement.test.ts)
also tries a refusal before the debit, a slow reply and a shutdown
while the connection is closing. For a full migration, [ring the midnight
bell](nightmare-hotel.md) between a debit and its missing reply.

Keep gate labels and answer meanings stable. Ordinary `choose` records positions. Use named reads
when request order can change. For a custom comparison, use
`checkSchedules` and call `schedule(candidate, { replay })` inside the
check.

[The museum](nightmare-museum.md#move-one-line) compares all twelve orders.
The [internal differential tests](../src/differential.test.ts) also compare
traced resource builders against direct acquisition.

### Can the first run spoil the second?

Suppose the old till increments the receipt number. Its replacement
forgets to. Give both programs the very same object and the second till
can simply read the number the first one left behind.

```ts
import { compareSchedules } from '@big-time/yeet/testing'

const roll = { next: 0 }
const tills = await compareSchedules(
  async (_, input) => ({ number: ++input.next }),
  async (_, input) => ({ number: input.next }),
  { seed: 1, maxRuns: 1, generate: () => roll },
)

if (tills._tag === 'Left' && tills.error._tag === 'Violation') {
  const saved = tills.error.input
  // saved: { next: number }
  console.log(saved.next, tills.error.outcome.number) // 0, 1
}
```

Yeet reports `Changed:number`. The second till sees zero. Each program
gets its own copy of the input, and the saved roll still starts at zero.
Yeet also copies each observation record when its program settles, so
reusing a log later cannot rewrite an earlier receipt. [Measure the cost
of isolation](benchmarks.md#comparing-schedules) with a 32-ticket roll.

**What can I copy?** Use primitives, plain data records and arrays.
Nested values can include Yeet outcomes, maps, sets, dates and ordinary
errors. Repeated references and cycles stay intact within each copy.
Keep functions, getters, custom classes and live handles out of generated
inputs and observations. Unsupported data produces `Rejected`. Build
connections inside the scenario and report what they did.

A closure can still share a till between programs. Set up fresh state
inside each run. For checks that need the original live outcome,
`checkSchedules` passes it directly to the invariant.

### Which printer jammed?

East and West each have a printer. West starts first after a refactor.
With `choose('ready', 'jammed')`, the first answer follows the first
request. The jam just walked across the room.

That can hide a real bug. In the [desk experiment](../src/choice-correspondence.test.ts),
a clerk also swapped the two results. The mistakes cancelled each other
out. All four positional replays agreed with the broken version.

When the answer belongs to a particular printer, use `choose.at`.
Save this example in its own file. The second version asks West first
and still owes East the right answer.

```ts
import { left, right } from '@big-time/yeet'
import { checkSchedules, schedule, type Controls } from '@big-time/yeet/testing'

function inspect(westFirst: boolean) {
  return async ({ choose }: Controls) => {
    const read = (desk: string) =>
      choose.at(desk, { ready: right(1), jammed: left('Jam') })

    const [a, b] = await Promise.all(
      westFirst ? [read('west'), read('east')] : [read('east'), read('west')],
    )
    return westFirst ? { east: b, west: a } : { east: a, west: b }
  }
}

const verdict = await checkSchedules(inspect(false), async (before, replay) => {
  const run = await schedule(inspect(true), { replay })
  if (run._tag === 'Left') return run
  const after = run.value.outcome
  // after.east: Right<1> | Left<'Jam'>
  for (const desk of ['east', 'west'] as const) {
    if (before[desk]._tag !== after[desk]._tag)
      return left({ _tag: 'Crossed', desk })
  }
  return right(undefined)
})
console.log(verdict) // Right with { runs: 4 }
```

Try returning `{ east: a, west: b }` unconditionally. When just one
printer jams, the comparison catches the crossed wires. In the replay,
`choice@"east"#1["jammed"]` means the **first read of East** jammed.

- **Answer identity.** The first key in `Object.keys(answers)` is the
  default. Use descriptive string keys. Yeet orders the other keys by
  name. Changing the default, the site or the set of keys produces
  `Diverged` on strict replay, even with `maxFaults: 0`. Replay records
  names, so keep their meanings stable. It cannot tell if you quietly
  changed what `jammed` returns.
- **Freshness.** Each call gets a fresh answer. Two calls for East are
  reads 1 and 2 in request order. For one status shared throughout a run,
  call `choose.at` once and share its promise.
- **Timing.** Named reads waiting at the same scheduling turn are queued
  in site order after pending positional choices. A later turn cannot
  jump the queue. To explore both timing orders, put `await gate(desk)`
  immediately before the read. That gives eight paths for two printers.
  A change across an `await` can still change the replay path.

All answers are evaluated at the call. If every answer is a live
`Either` you can also use `yield* choose.at(...)`. Plain and mixed
answers use `await`, just like `choose(...)`.

For shrinking, distinguish `MissedJam` from `FalseAlarm` if the direction
matters. A check that only reports `ChangedEast` allows one to shrink
into the other.

## Race a retry against a deadline

A warehouse has 30 ms to reserve a parcel. The first request takes 10 ms.
If the warehouse is busy, the caller waits 10 ms and tries once more.
Can the second answer arrive in time?

```ts
import { deadline, left, retry, right } from '@big-time/yeet'
import { checkSchedules, schedule, type Controls } from '@big-time/yeet/testing'

async function reserve({ signal, sleep, choose }: Controls) {
  return deadline({ signal, ms: 30 }, async function* (order) {
    return yield* retry(
      async function* (attempt) {
        await sleep(10, attempt)
        attempt.throwIfAborted()
        return yield* choose(right('reserved'), left({ _tag: 'Busy' }))
      },
      { signal: order, attempts: 2, on: ['Busy'], backoffMs: 10 },
    )
  })
}

// reserve(controls) → Promise<Exit<Timeout | { readonly _tag: 'Busy' }, 'reserved'>>

const report = await checkSchedules(
  reserve,
  (result) => (result._tag === 'Left' ? result : right(undefined)),
  { maxRuns: 20, shrink: true },
)

if (report._tag === 'Left' && report.error._tag === 'Violation') {
  const run = await schedule(reserve, { replay: report.error, trace: true })
  if (run._tag === 'Right') console.log(run.value.timeline)
}
```

A first-try success finishes at 10 ms. With one `Busy`, the second answer
and the deadline are both due at 30 ms. The search can select either
timer first. Here it finds a `Timeout` and stops at that violation.

- `now()` reads virtual milliseconds since the start of this run. Pass
  the scenario signal to Yeet and forward child signals to nested work.
  Deadlines, backoffs and trace events use that same clock.
- `sleep(ms)` waits for a nonnegative whole number of milliseconds or a
  [Temporal duration](concurrency.md#deadlines-and-retries). `sleep(ms, signal)`
  also wakes on abort. Check the signal before performing a side effect.
  A release can use plain `sleep(ms)` to finish cleanup after cancellation.
- Gates compete with the earliest timers. By default gates run first,
  then timers in registration order for a tie. Choosing a timer advances
  time directly to its due date. Each decision counts toward `limit`.
- `await choose(normal, ...alternatives)` selects a value. When every
  argument is a live `Left` or `Right`, use `yield* choose(...)` to propagate
  the failure or read the success. Plain values, promises and mixed choices
  use `await` and preserve the union of possible answers. Each call is
  independent, including repeated calls inside a retry.
  Positional choices resolve in request order before the next gate or timer. Put
  gates before calls to vary that order. Arguments are evaluated eagerly,
  so pass data or functions for deferred work. Replay records positions,
  so keep the order and meaning of alternatives stable.

Use deterministic test doubles and await all work. Real I/O, native timers,
`Date.now()` and arbitrary microtask interleavings fall outside the model.
Each run repeats the scenario's side effects.

[The Second Evening Edition](nightmare-press.md) combines this clock with
a speculative lease. It replays the same lost receipt against two retry
policies and checks a monitor failure during release.

### Bound combinations of dependency answers

A cloudy globe and wet glue can happen on the same night. With two
binary calls to `choose`, exhaustive search checks all four combinations.
The first argument is the default. Set `maxFaults` on `checkSchedules` to
limit how many calls per run may select any other argument. The scheduler
stops offering alternatives at the bound. Gates and timer orderings still
compete, including when `maxFaults` is zero.

| Ten binary choices in sequence | Complete runs |
| ------------------------------ | ------------: |
| `maxFaults: 0`                 |             1 |
| `maxFaults: 1`                 |            11 |
| `maxFaults: 2`                 |            56 |
| `maxFaults: 3`                 |           176 |
| Unrestricted                   |         1,024 |

For the last row, set `maxRuns: 1024`. The default 1,000 runs would return
`Limit` with combinations still unexplored. Use a seed to sample a larger
space. A passing seeded run covers the sample only. See [the workshop](nightmare-korvatunturi.md)
for independent weather, glue and incident choices.

Keep `maxFaults` with the decisions when saving a replay. Otherwise a
second run can offer different answers at the same choice.

## Shrink a failing schedule

Add `shrink: true` to minimize a violation. Yeet retries the scenario with
fewer choices that differ from the default order. Give it a `seed` to
sample schedules reproducibly instead of exhausting the tree. For varying
inputs, add `generate` and optionally `smaller` with that seed.

```ts
import { ensure } from '@big-time/yeet'
import { checkSchedules, schedule, type Controls } from '@big-time/yeet/testing'

async function batch({ gate }: Controls, size: number) {
  const order: number[] = []
  await Promise.all(
    Array.from({ length: size }, async (_, i) => {
      await gate('post')
      order.push(i)
    }),
  )
  return order
}

// batch(controls, size) → Promise<number[]>

const checked = await checkSchedules(
  batch,
  (order) => ensure(order[0] === 0, () => ({ _tag: 'OutOfOrder', order })),
  {
    seed: 41,
    maxRuns: 100,
    shrink: true,
    generate: (random) => 3 + Math.floor(random() * 3),
    smaller: (size) => (size > 1 ? [size - 1] : []),
  },
)

if (checked._tag === 'Left' && checked.error._tag === 'Violation') {
  const { input, original } = checked.error
  console.log(original?.input, input)
  const rerun = await schedule(batch, { replay: checked.error, trace: true })
  if (rerun._tag === 'Right') console.log(rerun.value.timeline)
}
```

`generate` receives a seeded random function. The scenario receives the
input after its controls. The check can also read it as its third argument,
after the outcome and schedule. The scenario, check, shrinker and each
replay receive [separate copies](#can-the-first-run-spoil-the-second) of
the input. Pass a violation,
its `original`, or just `{ input, replay }` to restore the case. Persist that
pair when the input is JSON-safe. Replay checks timer deadlines as well as
enabled choices. When trying a smaller input, Yeet follows the same order
of preferences as a passing comparison. A removed gate no longer blocks
later preferences. A timer can move, so Yeet matches its occurrence and
records the new due time for strict replay.

`smaller` supplies simpler inputs, in preference order. The search retries
inputs and schedule edits until none preserves the failure or it reaches
`maxShrinks` (default 256 extra runs). Candidates must have the same string
`_tag` or, for untagged errors, the same value by `Object.is`. Give different
invariants different tags. The shrinker first tries dropping whole groups
of non-default preferences, then progressively smaller groups down to
single changes. Two desks can switch ticket rolls together even when
moving either one alone prevents the race. This finds a local minimum.
[Trial counts](benchmarks.md#shrinking-cost) depend on how many choices matter.

The violation carries the best case in `input`, `outcome`, `error` and
`replay`. The unmodified case is in `original`. Inspect `shrinkRuns` and
`shrinkLimitReached` for the extra work. A successful seeded search returns
`Right({ seed, runs })` after the requested sample. Only the unseeded
`Right({ runs })` proves that every controlled order was checked.

## Repository checks

From the repository root, install dependencies with `bun install`. Pick the
smallest check that answers your question.

| I changed…                  | Run                                                            |
| --------------------------- | -------------------------------------------------------------- |
| A guide or an inferred type | `bun run test:docs`                                            |
| A package export            | `bun run test:package`                                         |
| Runtime behavior            | `bun run test:coverage` and `bun test ./src/`                  |
| A scheduling property       | [Replay the seed and shrink path](#reproduce-a-fast-check-run) |
| An end-to-end example       | [Run its Nightmare](nightmares.md#run-them)                    |

## CI evidence

The CI `test` job runs the Node suite with V8 coverage, the Bun suite, and
all four Nightmares on each runtime. The job uploads a `test-evidence`
artifact with the coverage summary and one JSON record per fast-check property
and runtime. Run `bun run test:coverage` for current statement, branch,
function, and line percentages across production TypeScript under `src/`.
Tests and test helpers are excluded. [CI workflow](../.github/workflows/ci.yml)

## Executable documentation

Run `bun run test:docs` to build the package, type-check the examples and
run them on Node and Bun. The [harness](../scripts/test-docs.ts) extracts
the actual TypeScript blocks from the README and composition guide, plus
selected deadline, diagnostics, stream, serialization and release examples. It supplies
local fixtures for the ledger, network and bank.

For examples registered with `checked`, the result type in the code comment
is itself compiled as the expected type. A stale union, a widened tuple or
a missing type comment fails the check. Negative cases must still be rejected
by TypeScript. Other snippets, including bundler configuration and partial
generator bodies, are illustrative.

## Packed consumers

Run `bun run test:package` to build and pack the library once, then install
the tarball offline in two temporary projects outside the repository. The
[consumer](../fixtures/package/consumer.mts) checks the published declarations
under NodeNext and bundler resolution with no ambient type packages. It runs
on Node and Bun, checks constructor identity across imports, hydrates a failure,
drains a stream and exercises a Vite transform with a skipped call. All six
adapters are imported. The test does not run six separate bundlers.

Each project first compiles a [library](../fixtures/package/library.mts)
that exports inferred results, requests and a generator. The test removes
its source before compiling the consumer. This checks that TypeScript can
emit the declarations and that the next project can still infer the exact
success and release types when delegating the exported work.

## Concurrency

[The scope fuzzer](../src/scope-fuzzer.test.ts) runs 54 exhaustive two-child
schedules, 240 seeded groups and 120 nested schedules both with tracing off
and on. Compare outcomes and abort reasons against each other and the model.
The [replay check](../src/trace-invariants.test-helper.ts) requires one
terminal event per operation, children settled before their owner, causes
pointing backwards and a distinct successful acquisition for each release.
[The election recount](nightmare-election.md) also compares
observable side effects during a failed release.

The [`trace-ownership` property](../src/trace-invariants.test.ts) combines
group races, retries and failing disposers. It compares results and resource
effects across untraced, full and bounded recordings. A bounded recorder
must deliver the same events to its observer and retain exactly the expected
suffix, even at capacity zero. Separate cases exercise observers that start
another scope, throw or return a rejected promise.

[The ferry](nightmare-ferry.md) runs 108 shutdowns and replays the
manifest after each one. To inspect an individual incident, run
`node examples/nightmare-ferry.mts recall/312/123`. The three fields select
the stop signal, manifest order and physical release order.

The [deadline model](../src/bounds-fuzzer.test.ts) checks all six orders
of completion, parent cancellation and expiry. Each order runs with a
successful body, a domain error and a defect, each with a clean or broken
release. All 36 cases run with tracing off and on. A controlled clock lets the
model hold release open to
check that the caller cannot observe settlement early. This is exhaustive
for that finite model. The same-tick timer race and cancellation during
backoff have [separate tests](../src/bounds.test.ts).

The retry property predicts the stopping point from the first attempt
that succeeds, fails permanently, gets cancelled or fails to release.
It compares the complete acquisition and release trace with that prefix.
The recovery property checks handler dispatch against reserved tags and
prototype keys. The budget property generates invalid delays and attempt
counts and checks that no work starts.

The [forkEach scheduling tests](../src/fork-each-schedule.test.ts) enumerate all
40 enabled event orders in the one-worker model. With two to five workers,
`fc.scheduler()` controls explicit gates before cancellation and at the start
and end of teardown. The property checks primary error selection, ordered
suppressed errors, exactly-once cleanup, and settlement after cleanup. The
suite also exercises reentrant close on every run.

The [select properties](../src/select.test.ts) vary when readers become ready
and count the turns each ready reader waits. The cleanup property schedules
pending reads and iterator returns under parent cancellation and consumer exit,
including failing disposers. Their report names are `select-fairness` and
`select-cleanup`.

The [broadcast properties](../src/broadcast-fuzzer.test.ts) schedule source pulls and up to six consumers with independent stopping points. They check ordered delivery, the lag bound, and source retirement. Shutdown cases vary parent cancellation, a domain rejection, and defects in the pending read, rollback, and iterator close. They check the primary failure, defect multiplicity, and exactly-once teardown. The duplicate-rollback counterexample also runs as a pinned regression.

For a longer run, set `FC_RUNS=2500` and `FC_SEED=123` when running the property file on either runtime. A replay starts at the saved case and stops at the first failure. If the
case now passes, fast-check can try additional candidates from the same
shrink path. The report records the actual run count.

## Cancel at each dependency boundary

The [receipt experiment](../src/cancellation-sweep.test.ts) passes three
ordinary functions to a retrying lookup. Only the test doubles for `open`,
`read` and `close` know about gates. Each run gets a fresh connection log
and parent signal. The first read reports `Busy` and the second succeeds.

```sh
bun test src/cancellation-sweep.test.ts
node node_modules/vitest/vitest.mjs run src/cancellation-sweep.test.ts
```

A successful run records six gates. Race a single abort against those gates
and enumerate the enabled choices, including an abort after settlement.
Check an already cancelled parent separately.

| When the parent cancels                   | Expected result                                  |
| ----------------------------------------- | ------------------------------------------------ |
| Before the lookup                         | `Aborted` without opening a connection           |
| During either open or read                | `Aborted`, with every acquired connection closed |
| During the first close                    | `Aborted` before the next attempt starts         |
| During the last close or after settlement | The committed receipt                            |

The second test deliberately skips cleanup when the parent is cancelled.
The explorer shrinks a leak on the second connection to three decisions.
Cancel while the first open is pending, let the open finish, then let the
close finish. Replay against both implementations and both return `Aborted`.
Only the broken one fails the `LeakedConnection` check. The test checks
the actual effects at settlement because a release callback can return
success without closing anything.

This covers the explicit waits in this fixture. It cannot interrupt an
arbitrary microtask or replay a live database. The lookup uses zero backoff
so no real timer decides which gate is ready.

### Race simultaneous releases

The [concurrent fixture](../src/cancellation-sweep.test.ts) gives each
`forkAll` child a read and a release gate. A local function preserves the
literal value and release error of each reader. The call site needs no
task interfaces or explicit error union.

```ts
const ledger = reader('ledger', 42, flush)
const audit = reader('audit', 'ok', archive)
const result = await scoped(signal, async function* (owner) {
  return yield* owner.forkAll([ledger, audit])
})
// result: Exit<never, [42, 'ok'], typeof flush | typeof archive>
```

TypeScript infers the success tuple `[42, 'ok']` and both release tags.
The test explores all 30 orders of the four gates and one parent abort,
then replays each with tracing. It repeats the sweep with a throwing audit
release. A separate sweep covers 630 orders with three readers whose
releases all return typed failures.

The smallest race needs two releases. Let the ledger fail to flush, cancel
the parent while it waits for the audit, then let the audit fail to close.
The parent reports `Aborted`. Both release failures must survive exactly
once as `Rejected` causes. The group reports the ledger failure first
and the audit failure second. If both closes
finish before cancellation, the first failure stays primary.

## Check ownership across a cancellation

The [ownership tests](../src/ownership-laws.test.ts) and
[acquisition matrix](../src/acquisition.test.ts) exercise three rules.

- **Recognize cancellation by its cause.** A losing factory can reject
  with its signal's reason without spoiling the winner. A distinct
  rejection during cancellation must survive exactly once.
- **Keep ownership across callbacks and awaits.** Cancel while a builder
  waits for its final value or while a source opens. Release what opened,
  even if cancellation prevents delivery. Start no further work.
- **Read once, share the result.** Give a broadcast source a value getter
  that creates a fresh object. Every reader must receive the same reference.

```sh
bun test src/ownership-laws.test.ts src/acquisition.test.ts
```

## Close a worker pool during a callback

**Once a callback starts work, the owner must be able to cancel and join
it.** A callback can request shutdown before returning the iterator,
promise or worker handle that shutdown needs. Stop accepting new work
immediately. Finish registering the operation already in progress before
taking the list of things to close.

The [ownership tests](../src/ownership-laws.test.ts) exercise this with
a real scope and a resource held across shutdown. The
[TLA-ts model](../fixtures/fork-each.tla.ts) imports the same worker pool
and substitutes a small owner for the host abort signal.

```sh
bun test src/ownership-laws.test.ts
npx --yes --package=tla@0.0.23 tla fixtures/fork-each.tla.ts -noTE -continue
```

The model checks one item at concurrency one. It calls `.return()` in the
source factory, during a pull, in either result getter, at worker startup
or after registration. It checks that shutdown prevents further pulls and
launches, joins pending work, aborts unfinished workers and closes the
source once after the pull settles. The gate opens after a bounded number
of microtasks. The check makes no progress guarantee for an operation
that never settles.

## Replay a worker schedule

The worker experiment uses [public shrinking](#shrink-a-failing-schedule).
Its saved incident keeps the original fixture format with the input under
`plan` and the replay decisions under `decisions`.

Run the [saved example](../fixtures/fork-each-schedule.json) to see decisions
interleaved with trace events. This schedule exposed simulated early settlement
in the test harness. The real worker pool should pass it.

```sh
YEET_REPLAY=fixtures/fork-each-schedule.json node node_modules/vitest/vitest.mjs run \
  src/fork-each-schedule.test.ts -t 'explores seeded' --reporter=verbose --silent=false
YEET_REPLAY=fixtures/fork-each-schedule.json bun test src/fork-each-schedule.test.ts -t 'explores seeded'
```

Omit `YEET_REPLAY` to search 100 seeded worker plans with two to five workers.
On a failed invariant, the explorer tries removing workers, failure flags
and non-default choices until no single tested reduction preserves the same
failure. It writes the reduced plan and full decisions to
`fuzz-results/{node,bun}-fork-each-schedule.json` or `FUZZ_REPORT_DIR`.
Pass that file to either command. Replay compares effects and outcomes with
and without tracing. A changed enabled set reports the first divergent
zero-based index, expected decision and available gates.

The one-worker test compares enumeration against an independent finite model.
Broadcast shutdown also replays each enumerated order with tracing. Seeds
and paths for the separate fast-check properties are described below.

## Defect boundaries

The [boundary tests](../src/boundaries.test.ts) exercise throwing getters,
revoked proxies, interrupted launches, unreadable outcomes and failing
iterator cleanup. A property generates foreign thenables that resolve,
reject or throw in different orders. The first settlement wins and the
getter runs once. A second property compares `firstOf` with its lowered
form on empty searches, early returns, failed reads and broken finalizers.

The [nested iterator model](../src/iterator-fuzzer.test.ts) checks that all
enclosing generators unwind exactly once. A reader still pulling at exhaustion
observes a failed close as a final item. An early return completes the chain
without suspending another `yield*`. [Stream cleanup](streams.md#closing-a-stream)

The `async-attempt` property generates direct, aliased, saved and wrapped
steps with eager promises, thunks, thenables, rejection mappers and nested
payloads. It compares outcome identity, effects and the cancellation state
at each successful resumption. A pinned case covers a wrapped step followed
by a direct step with cancellation queued between turns.

## Recovery and schema checks

The [recovery fixture](../src/unplugin/transform.test.ts) sends the same
randomized payment history through the interpreter and the optimizer.
It checks which tickets the bank recorded, whether each success returns
the original ticket and how much the bank paid on a disputed fare.
Separate cases compare getter traces and the boundary between a producer
exception and a handler defect. [How fusion works](optimizer.md#recovering-a-payment)

The [schema property](../src/parse.test.ts) compares `parse` with the
vendor's result, including a successful transformation to `undefined`.
The [allocation benchmark](benchmarks.md#scope-and-schema-allocation-costs)
measures decoding and signal retention outside the correctness suite.

## Reproduce a fast-check run

The [property helper](../src/property.test-helper.ts) uses fast-check 5.
Use `fc.property` for both synchronous and asynchronous predicates and
await `checkProperty`. The helper collects the completed run through a
plugin and preserves the default reporter's error and cause.

CI chooses one fresh signed 32-bit seed for Node and Bun. Each property runs
100 generated cases by default. Each pinned regression runs from its saved
seed and shrink path. A report contains the property name, seed,
runtime, fast-check version, run and shrink counts, and the path when available.
Failures also include fast-check's counterexample and scheduler trace when
applicable. Locally, failures write to `fuzz-results/`. Set `FUZZ_REPORT_DIR`
to save successful runs as well.

Use the same revision, lockfile, and runtime. For example, replay the
reentrant-close counterexample against the generated property with:

```sh
FC_SEED=-1573119101 FC_PATH=0:0:0 node node_modules/vitest/vitest.mjs run \
  src/fork-each-schedule.test.ts -t 'preserves primary and suppressed errors'
```

For Bun, use `bun test` with the same file, filter, and environment variables.
Target the single property named in the report when supplying a path. Omit
`FC_PATH` to repeat a full seeded run.

| Report property              | Test file                      | Test name filter                        |
| ---------------------------- | ------------------------------ | --------------------------------------- |
| trace-ownership              | src/trace-invariants.test.ts   | preserves effects, settlement           |
| retry-lifecycle              | src/bounds-fuzzer.test.ts      | matches a retry state machine           |
| recover-dispatch             | src/bounds-fuzzer.test.ts      | dispatches once                         |
| invalid-budgets              | src/bounds-fuzzer.test.ts      | rejects invalid budgets                 |
| fork-each                    | src/fork-each-schedule.test.ts | preserves primary and suppressed errors |
| fork-each-regression         | src/fork-each-schedule.test.ts | replays the minimized                   |
| thenable-boundaries          | src/boundaries.test.ts         | reads a foreign then                    |
| first-of-boundaries          | src/unplugin/transform.test.ts | preserves empty searches                |
| nested-iterators             | src/iterator-fuzzer.test.ts    | unwinds nested iterators                |
| ndjson                       | src/stream-fuzzer.test.ts      | matches a whole-buffer                  |
| schedule-menus               | src/schedule-laws.test.ts      | visits exactly the binary answers       |
| schedule-differences         | src/schedule-laws.test.ts      | compares in reference order             |
| optimizer-ledgers            | src/unplugin/transform.test.ts | unwinds generated ledgers               |
| select-fairness              | src/select.test.ts             | gives every ready source                |
| select-cleanup               | src/select.test.ts             | joins interrupted pulls                 |
| broadcast-delivery           | src/broadcast-fuzzer.test.ts   | delivers ordered prefixes               |
| broadcast-cleanup            | src/broadcast-fuzzer.test.ts   | joins a pending pull                    |
| broadcast-cleanup-regression | src/broadcast-fuzzer.test.ts   | replays the duplicated rollback         |
| parse-schema                 | src/parse.test.ts              | matches the vendor                      |
| recovery-ferry               | src/unplugin/transform.test.ts | replays ferry credits                   |
| async-attempt                | src/unplugin/transform.test.ts | preserves async attempt                 |
| async-attempt-regression     | src/unplugin/transform.test.ts | preserves async attempt                 |
| optimizer                    | src/unplugin/transform.test.ts | preserves outcomes and effect order     |

The hand-written scope, resource, stream, and forkEach seed sweeps replay their
fixed ranges directly from the test files.
