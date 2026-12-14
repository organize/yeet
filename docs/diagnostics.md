[← Documentation](README.md) · [Scope ownership](concurrency.md)

# Why is the ledger still open?

The bank declined the payment. The worker has stopped. Why hasn't the job
returned? A scope waits for its resources, too. Take a snapshot while the
job is stuck and another after it settles.

```ts
import { left, right, scoped } from '@big-time/yeet'
import { createTrace, formatTrace } from '@big-time/yeet/diagnostics'

const trace = createTrace()
const flushing = Promise.withResolvers<void>()
const flushed = Promise.withResolvers<void>()

const job = scoped(trace.signal, async function* (scope) {
  yield* scope.acquire(
    () => right('ledger'),
    async () => {
      flushing.resolve()
      await flushed.promise
    },
  )

  return yield* await scope.fork(() => left({ _tag: 'Declined' }))
})

await flushing.promise
const live = trace.snapshot()
console.log(formatTrace(live))

flushed.resolve()
const outcome = await job
// outcome: Exit<{ readonly _tag: 'Declined' }, never>
const report = JSON.stringify(trace.snapshot())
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

## Following the work

Pass `createTrace({ signal: request.signal }).signal` as a parent to keep
request cancellation. Forks, spawned tasks, groups, workers and broadcast
inherit the recording. Pass the current scope signal explicitly to nested
`scoped`, `deadline` and `retry` calls. An unrelated scope has its own lifetime
and will stay out of the recording.

- `events` is chronological. Each event's `id` starts at 1 within a recording.
  `at` is elapsed milliseconds. `operation` is the ID of its start event.
  `parent` points to the owning operation or is null at the root.
- `kind` names the operation. Group members and workers carry a zero-based
  input `index`. Retry attempts count from 1. A backoff has its own lifetime.
- `phase` starts at `start`. A `cancel` records a request to stop and
  `closing` marks teardown. Either can still leave work pending. The final
  phase is `success`, `failure` or `unknown` for an opaque outcome.
- `cause` links to an earlier event when known. A race winner can cause
  a sibling cancellation even on success. A forwarded outcome can be
  linked by object identity. Rebuilding an error loses that link.
- `pending` contains the latest event for each open operation. Ordinary
  promises inside a body are visible only through their owning operation.

## Exporting traces

Use `createTrace({ onEvent })` for a synchronous feed of frozen events.
The recorder ignores thrown errors and rejected promises from the observer.
Keep the callback short. It runs on the application's thread.

Snapshots retain event metadata and string error tags. They omit payloads,
stack traces, resources and raw abort reasons. Treat tags as public data.
Each recorder keeps its entire history, so use one per request or bounded
job. Without a traced signal, the runtime creates no events. The recorder
and renderer ship together in the optional diagnostics entry point.

[Follow a blocked release in Nightmare VIII](nightmare-viii.md) ·
[Compare recording costs on Node and Bun](benchmarks.md#diagnostics-under-load)
