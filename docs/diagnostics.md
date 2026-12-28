[Guide](README.md) · [Recipes](recipes.md) · [Scope ownership](concurrency.md)

# Diagnostics

| Question                                   | Tool                                                                        |
| ------------------------------------------ | --------------------------------------------------------------------------- |
| What can I keep from a failed job?         | [Inspect a failure](#inspect-a-failure) with `inspectFailure`               |
| Why is the ledger still open?              | [Read a timeline](#read-a-timeline) with `formatTrace`                      |
| Which operation failed first in the chain? | [Follow the cause](#which-failure-escaped) with `explain`                   |
| Who is holding up the stream?              | [Inspect live queues](#watching-a-slow-consumer) with `pending()`           |
| Can I leave this running?                  | [Bound history](#controlling-history) or [export events](#exporting-traces) |

## Inspect a failure

The kitchen took too long to answer. Then the courier's ledger refused to
close. Logging just `Suppressed` leaves the next shift with a small mystery.
Give `inspectFailure` the error inside the `Left`. It works without a trace.

```ts
import { suppressed } from '@big-time/yeet'
import { inspectFailure } from '@big-time/yeet/diagnostics'

const failure = suppressed({ _tag: 'Timeout', ms: 350 }, [
  { _tag: 'LedgerStuck', ticket: 42 },
])
const report = inspectFailure(failure)
// report: FailureReport
const record = JSON.stringify(report)
```

```json
{
  "primary": { "kind": "domain", "tag": "Timeout" },
  "cleanup": [{ "kind": "domain", "tag": "LedgerStuck" }],
  "truncated": false
}
```

Make retry decisions on the original failure. A bare timeout may be
retryable, while this one carries a failed release. Store the report beside
the decision. Add any approved details, such as a timeout in milliseconds,
explicitly. For a round trip through a trusted schema, see
[serializing an exit](serialization.md#scoped-results).

- `primary` is null after a successful operation with failed cleanup.
  Otherwise its kind is `domain`, `aborted`, `rejected`, `aggregate` or
  `unknown`. Untagged values get a null tag.
- `AllFailed` and `ChecksFailed` keep their inputs in `errors`. A null
  slot marks a cleanup-only input. The report gathers cleanup in one
  list, counting a shared incident once and independent releases separately.
- Only own string tags are copied. Keep tags free of secrets. Messages,
  stacks, rejection causes, cancellation reasons and application fields stay
  out of the report. An unreadable tag becomes unknown.
- The primary and cleanup each get a budget of 64 nodes. Inspection reads
  at most 64 incident slots and eight levels of nesting. It omits tags
  longer than 128 UTF-16 code units. Check `truncated` for exceeded limits
  or malformed collections.

## Read a timeline

The bank declined the payment. The worker has stopped. Why hasn't the job
returned? A scope waits for its resources, too. Take a snapshot while the
job is stuck and another after it settles.

```ts
import { acquire, left, right, scoped } from '@big-time/yeet'
import { createTrace, formatTrace } from '@big-time/yeet/diagnostics'

const trace = createTrace()
const flushing = Promise.withResolvers<void>()
const flushed = Promise.withResolvers<void>()

const job = scoped(trace.signal, async function* (scope) {
  yield* acquire(
    () => right('ledger'),
    async () => {
      flushing.resolve()
      await flushed.promise
    },
  )

  return yield* scope.fork(() => left({ _tag: 'Declined' }))
})

await flushing.promise
const live = trace.snapshot()
console.log(formatTrace(live))

flushed.resolve()
const outcome = await job
// outcome: Exit<{ readonly _tag: 'Declined' }, never>
const finished = trace.snapshot()
console.log(formatTrace(live, finished))
const report = JSON.stringify(finished)
```

Look at the last two lines first. The fork has finished. The release is still
running, and the owner is closing. Times vary on each run.

```text
0.07ms  #1 scoped start
0.24ms  #2 acquire start under #1
0.36ms  #3  #2 acquire success
0.51ms  #4 fork start under #1
0.63ms  #5  #4 fork closing "Declined"
0.67ms  #6  #4 fork failure "Declined" ← #5
0.72ms  #7  #1 scoped closing "Declined" ← #6
0.80ms  #8 release start under #1 ← #3
Pending (2)
  #1 scoped · closing · 0.79ms
  #8 release · running · 0.06ms
```

Event #7 points back to the failure in #6. The release in #8 points to the
acquisition that registered it in #3. Once the flush finishes, the final
snapshot has no pending work. The earlier snapshot stays unchanged.

`formatTrace(live, finished)` skips matching lines at the start and end.
The `-` block shows the first recording and the `+` block shows the second.
Everything between the first and last differences is included, even lines
that occur in both blocks. Timestamps and operation IDs count, so virtual
time helps when comparing separate executions. For a [scheduled race](testing.md#compare-a-failure-with-a-passing-run),
pass the two runs captured with `trace: true` to include gate and timer
decisions alongside the scope events.

## Following the work

Pass `createTrace({ signal: request.signal }).signal` as a parent to keep
request cancellation. Forks, spawned tasks, groups, workers and broadcast
inherit the recording. Pass the current scope signal explicitly to nested
`scoped`, `deadline` and `retry` calls. An unrelated scope has its own lifetime
and will stay out of the recording.

- `events` is chronological. Event IDs start at 1 within each recording.
  `at` is elapsed milliseconds. `operation` is the ID of its start event.
  `parent` points to the owning operation or is null at the root.
- `kind` names the operation. Group members and workers carry a zero-based
  input `index`. Retry attempts count from 1. A backoff has its own lifetime.
- `phase` starts at `start`. A `cancel` records a request to stop and
  `closing` marks teardown. Either can still leave work pending. The final
  phase is `success`, `failure` or `unknown` for an opaque outcome.
  A sibling that already finished when the winner was announced has no
  later cancellation event.
- `cause` links to an earlier event when known. A race winner can cause
  a sibling cancellation even on success. A forwarded outcome can be
  linked by object identity. Rebuilding an error loses that link.
- `pending` contains the latest event for each open operation. Ordinary
  promises inside a body are visible only through their owning operation.

## Which failure escaped?

A card charge fails, then closing the ledger fails too. Give the callbacks
labels so that the incident report can identify both pieces of work.

```ts
import { acquire, left, right, scoped } from '@big-time/yeet'
import { createTrace, explain, named } from '@big-time/yeet/diagnostics'

const recording = createTrace()
const charge = named('charge-card', () => left({ _tag: 'Declined' }))

const payment = await scoped(
  recording.signal,
  named('checkout', async function* (owner) {
    yield* acquire(
      named('ledger', () => right('open')),
      async () => Promise.reject('disk offline'),
    )
    return yield* owner.fork(charge)
  }),
)
// payment: Exit<{ readonly _tag: 'Declined' }, never>

const report = explain(recording.snapshot())
// report: TraceExplanation
console.log(report.summary)
```

```text
"checkout" · failure
  "Declined" in "charge-card"
  Releases · 0 succeeded, 1 failed
  Release failed in "ledger"
```

The caller receives `Suppressed`. The report follows the primary cause
back to the charge. The ledger appears separately under `failedReleases`.
A release inherits its acquisition label unless the disposer has its own.

For `resource.first`, follow the input index across two operations.
A `resource.first` success marks selection and causes sibling cancellation.
The winning `resource.candidate` remains open through use and release.
If delivery stalls, look for a closing sibling and its pending releases.

Use `named(label, callback)` with scopes, deadline and retry bodies, fork
groups, individual forks, spawned tasks, workers and acquisitions. It returns
a new callable and leaves the original alone. A label adds no await boundary.
A named worker still has its input index. Stream keys remain in `name` and
the optional callback label lives in `label`.

Each entry in `report.roots` describes one visible root in launch order.
A failed root's `chain` starts with its final event and follows recorded
causes to `origin`. Successful and pending roots have empty chains, even if
a retry failed earlier. The cancellation and release lists include the
whole visible subtree, including race losers. If a link falls outside the
retained window, `origin` is undefined. Check `report.dropped` before using
counts from a bounded recording. With no history, only live roots are visible.

## Watching a slow consumer

The archive has stopped reading. With a queue of two entries the producer
can get exactly two letters ahead. Inspect the live queues while the archive
is paused, then let it drain.

```ts
import { scoped } from '@big-time/yeet'
import { createTrace } from '@big-time/yeet/diagnostics'

const trace = createTrace({ capacity: 64 })
const resume = Promise.withResolvers<void>()
const full = Promise.withResolvers<void>()

const job = scoped(trace.signal, (scope) =>
  scope.broadcast(
    async function* () {
      yield 'first'
      yield 'second'
      yield 'third'
    },
    {
      async archive(letters) {
        await resume.promise
        let count = 0
        for await (const _ of letters) count++
        return count
      },
      async preview(letters) {
        for await (const letter of letters) {
          if (letter === 'second') full.resolve()
        }
        return true
      },
    },
    { maxLag: 2 },
  ),
)

await full.promise
const live = trace.pending()
// live: readonly PendingOperation[]
for (const op of live) {
  if (op.kind === 'broadcast.consumer') {
    console.log(op.name, op.lag, op.maxLag)
    // op.lag: number
  }
}
resume.resolve()
const result = await job
// result: Exit<never, { archive: number; preview: boolean }>
```

Look for `broadcast.producer` in state `blocked` and the `archive` consumer
with `lag` equal to `maxLag`. A consumer that has stopped reading but is
still finishing its callback can appear as `retired`. Lag counts queued
items and excludes the item already handed to a consumer.

For `select`, each `select.source` carries the input name. A source may be
`waiting` for its next item, `ready` in the queue, or `consuming` while
the caller handles its item. Names come from the original keys, with symbols
converted to strings. These are live observations. Queue changes do not
generate per-item events.

## Controlling history

Use `trace.pending()` to poll live work. Each entry includes `elapsedMs`
since the operation started, even after its start event leaves the history.
The cost depends on the number of open operations. A full `snapshot()`
also copies retained history.

| Options                                 | History in each snapshot                            |
| --------------------------------------- | --------------------------------------------------- |
| `createTrace()`                         | All events for the lifetime of the recorder         |
| `createTrace({ capacity: 1024 })`       | The latest 1,024 events in chronological order      |
| `createTrace({ capacity: 0, onEvent })` | No history. The observer still receives every event |

Use a nonnegative safe integer. An invalid or unreadable capacity disables
history. The limit applies to events, independently of live operations.
`snapshot.dropped` counts omitted events. Event IDs never reset on eviction.
A cause or parent may point outside the window. To find an event by ID,
use `snapshot.events[id - snapshot.dropped - 1]` and handle `undefined`.
Keep the observer feed if you need to resolve older links.

## Exporting traces

Use `createTrace({ onEvent })` for a synchronous feed of frozen events.
The recorder ignores thrown errors and rejected promises from the observer.
Keep the callback short. It runs on the application's thread.

Snapshots retain event metadata and string error tags. They omit payloads,
stack traces, resources and raw abort reasons. Treat labels, tags and input names as public data.
For long-running jobs, choose a bounded capacity. Without a traced signal, the runtime creates no events. The recorder
and renderer ship together in the optional diagnostics entry point.

[Follow a blocked release in the election recount](nightmare-election.md) ·
[Compare recording costs on Node and Bun](benchmarks.md#diagnostics-under-load)
