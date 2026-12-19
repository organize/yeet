# Guide

[Yeet](../README.md) represents success and failure as values. Start with
[one expense claim](../README.md#quick-start). You'll see the inferred error
union, write a caller that handles every case, then apply a
[posting policy](../README.md#add-a-business-rule) in a [batch job](../README.md#four-workers-one-ledger).

## How do I read a flow?

Look at the line that receives a result. It tells you who handles the failure.

| In a generator                             | What happens                                                                     |
| ------------------------------------------ | -------------------------------------------------------------------------------- |
| `const result = await read()`              | If `read` returns an `Either`, you can inspect either branch here.               |
| `const row = yield* parse(schema, input)`  | [Delegate a Yeet outcome promise](composition.md#delegate-or-inspect).           |
| `const row = yield* await read()`          | Wait for the `Either`. Keep its success value or end the flow with its failure.  |
| `const row = yield* attempt(() => read())` | Handle a plain value or an `Either`. Capture throws and rejections at this step. |
| `return left(error)`                       | Send a failure directly to the caller.                                           |
| `return right(result)`                     | Keep a result as data inside a success.                                          |

Use `either` for a sequence of steps. Switch to `scoped` when the work owns a
resource, starts children or needs cancellation. Both let you use ordinary
TypeScript control flow between steps.

## Build a feature

| I want to…                                                   | Start here                                                          |
| ------------------------------------------------------------ | ------------------------------------------------------------------- |
| Check unknown input with a schema I already use              | [Parse and transform](composition.md#parse-with-an-existing-schema) |
| Show every problem on a form                                 | [Accumulate errors](composition.md#accumulate-errors-with-validate) |
| Fall back to a cache for one error                           | [Recover selected tags](composition.md#recover-selected-tags)       |
| Choose between sequential and concurrent work                | [Composition](composition.md)                                       |
| Retry a busy service within one time budget                  | [Deadlines and retries](concurrency.md#deadlines-and-retries)       |
| Keep a shared connection open until the last worker finishes | [Resource ownership](concurrency.md#scoped-resources)               |
| Process a large feed without starting every job at once      | [Bounded workers](concurrency.md#bounded-workers)                   |
| Read a response, NDJSON or server-sent events                | [Streams and bytes](streams.md)                                     |
| Validate a result received from another service              | [Serialization and schemas](serialization.md)                       |

## Investigate a problem

- **A race is hard to reproduce.** [Shrink the input and schedule](testing.md#shrink-a-failing-schedule), then replay the failure.
- **The request won’t finish.** [Inspect pending work](diagnostics.md) and find the child, reader or disposer still holding the door.
- **Cleanup failed too.** [Read the primary failure and release errors](diagnostics.md#which-failure-escaped).
- **The build left a generator in place.** [Ask the optimizer why](optimizer.md#why-a-call-stayed-on-the-runtime).
- **A hot loop looks expensive.** [Measure it](benchmarks.md) and [configure the optimizer](optimizer.md#configuration).

## Look things up

The [API reference](reference.md) groups exports by job. The [Nightmares](nightmares.md)
are complete programs with assertions. For the full tour, board
[The Last Ferry to Yesterday](nightmare-ferry.md). Bring your receipt.

[Testing and replay](testing.md) · [What’s new in 0.11](releases/v0.11.0.md) · [Release notes](https://github.com/organize/yeet/releases)
