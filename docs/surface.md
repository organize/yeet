[Design](architecture.md) · [API reference](reference.md) · [The ledger example](../README.md#four-workers-one-ledger)

# What would break if we deleted it?

Start with an ordinary function. If approval can fail, return an `Either`.
If the next line needs the approved amount, delegate with `yield*`. Bring in
a scope when someone has to keep the ledger open. The rest of the API
should explain a choice the program actually has to make.

For changes to acquisition, spawn and fork handles, see [moving from 0.14](releases/v0.15.0.md#moving-from-014).

## Migrating from 0.12

| Previous use                                                 | Use now                                                                                                                                          |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `new Left(error)`, `new Right(value)` from the root          | `left(error)`, `right(value)`. Keep `import type { Left, Right }` at the root. Import the classes from `@big-time/yeet/result` for `instanceof`. |
| `isLeft` or `isRight` from the root or `/flow`               | Compare `item._tag`, including in `.filter()`. For a callback or a potentially throwing property read, import the predicate from `/result`.      |
| `fromJSON`, `isSerializedEither`, `outcomeTag` from the root | Import from `/result`.                                                                                                                           |
| `signal.reason === siblingSettled()` or `forkEachStopped()`  | Compare directly with `siblingSettled` or `forkEachStopped`. Both values are frozen and shared.                                                  |
| `success.next()` or `success.done`                           | Read `success.value`. Iterator consumers can use `success[Symbol.iterator]()`.                                                                   |
| `import { yeet } from '@big-time/yeet/unplugin'`             | Use the default import. The plugin's internal transform result type `YeetTransformResult` is no longer exported.                                 |

Rebuild previously optimized code alongside the runtime. Old output may
call the removed internal `Attempt.run()` hook.

The [entry point tests](../src/public-api.test.ts) lock the runtime names.
The [packed consumer](../fixtures/package/consumer.mts) checks narrowing,
constructor identity and which operations TypeScript exposes.

## Could we delete `fork`?

For two required results use `forkAll`. For a monitor whose failure must
stop its owner use `spawn`. A single fork earns its place when a child
must start now, stay owned and still allow the caller to recover locally.

- A nested `scoped(signal, read)` receives cancellation. Leaving its promise
  unattended allows the caller to exit before `read` releases its handle.
- A spawned child can fail its owner even when the caller recovers its join.
- A one-element group can do the job. `forkAll([read])` adds a tuple and
  [costs more](benchmarks.md#reading-a-fork). `forkRace([read])` asks the
  reader to reason about a race with one entrant.

One handle implementation now covers a single fork, a group and a
broadcast. The [press](nightmare-press.md#when-the-wire-is-busy) shows
what the scope owes if nobody takes the result.

## Can this operation refuse?

| Keep                      | What the shorter program loses                                                                                                                                                                                                                                                                 |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `left`, `right`, `either` | A plain tagged object can be inspected. Delegating it also needs an iterator, a typed success return and a runner that unwinds on failure.                                                                                                                                                     |
| `isOutcome`               | A JSON envelope can have exactly the same fields as a live outcome. Only the latter participates in delegation.                                                                                                                                                                                |
| `ensure`                  | A guard can narrow the success type across an extracted step. A failing predicate or error factory can itself throw.                                                                                                                                                                           |
| `capture`, `attempt`      | [Capture](composition.md#capture-instead-of-short-circuit) starts a thunk once now and preserves an existing branch by identity. [Attempt](composition.md#map-a-rejection-with-attempt) starts a thunk per delegation. An existing promise is already running and both observe it immediately. |
| `recover`, `match`        | Recovery removes just the handled tags from the inferred failure union. Matching requires every remaining case and returns an ordinary answer.                                                                                                                                                 |

The sequential entry `/flow` exposes those same eight operations plus
`isOutcome` in a smaller module graph. Generated helpers stay on the
chosen entry. Use the root throughout a program that also needs scopes.

A fresh `left(busy)` and a failed release can look identical. Both pass
`isOutcome`. In `all([left(flush), value])`, the fresh refusal loses to
`flush`, while the failed release survives under `Suppressed`. A guard
that accepted only outcomes without recorded cleanup would silently drop
the failed release in `values.filter(isEither)`. Keep the original value
and let `all` account for cleanup.

## Who owns the work?

| Keep                                      | What the shorter program loses                                                                                                                                                                                                                     |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scoped`, `acquire`                       | A block with `await using` closes at block exit. A scope joins its children before releasing their handles and can report typed release failures.                                                                                                  |
| `resource`, `.shared()`, `resource.first` | A description can compose dependent or parallel opens. Sharing gives one open and release per owner. A successful search transfers the winning branch with its children and drains the losers. Racing bare handles can close the winner too early. |
| `fork`, `spawn`, `join`                   | A fork starts immediately and its caller chooses how to handle the answer. A delegated spawn makes failure stop the owner at launch or later, even without a join. Joining reads the same child again.                                             |
| `forkAll`, `forkFirst`, `forkRace`        | The group needs every success, the first success or the first settlement respectively. Each decision cancels and joins unfinished siblings. A fast refusal distinguishes the last two.                                                             |
| `deadline`, `retry`                       | A timer race can leave work running. A retry can overlap the previous attempt's cleanup. Each runner owns a scope and waits for it to close.                                                                                                       |

See [the lease renewal](concurrency.md#start-a-child-with-typed-failures)
and [the two printing presses](nightmare-press.md).

## One answer or many?

| Keep                                                          | What the shorter program loses                                                                                                                                                          |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `all`, `collect`, `firstOf`                                   | Independent jobs can preserve tuple or record shape with input-ordered failure, or partition values and live failures. Ordered fallback stops pulling on success and closes the source. |
| `validate`                                                    | A later check can need an earlier value. A partition loses that dependency. [Resumable checks](../src/sequences.test.ts) keep independent checks running after a refusal.               |
| `forkEach`, `select`, `broadcast`                             | Bounded workers deliver completions. Fair selection keeps each item correlated with its source. Broadcasting reads once and bounds how far consumers can fall behind.                   |
| `/stream` • `chunks`, `lines`, `ndjson`, `sse`                | Incremental decoding must respect split characters, record boundaries, limits and early close.                                                                                          |
| `/stream` • `bytes`, `text`, `json`, `collectText`, `consume` | Whole-body readers enforce limits and report read, decoding or parsing failures. Text pieces need their own bound. A fallible consumer can stop the next pull and await teardown.       |

## What survived cleanup?

| Keep                                                                                                                   | What the shorter program loses                                                                                                                                  |
| ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `aborted`, `rejected`, `suppressed`                                                                                    | Constructing an exit by hand needs stable literal tags and precise types for the reason, defect, primary error and secondary failures.                          |
| `siblingSettled`, `forkEachStopped`                                                                                    | A caller can supply any abort reason, including a lookalike. Identity distinguishes Yeet's two normal shutdown reasons.                                         |
| `/result` • `Left`, `Right`, `isLeft`, `isRight`, `outcomeTag`                                                         | Class identity, defensive predicates and a display label that survives throwing getters. The factories and live check share their identities with the root.     |
| `/result` • `isSerializedEither`, `fromJSON`                                                                           | Checking an envelope and restoring a trusted outcome are separate decisions. Neither validates a payload.                                                       |
| `/schema` • `parse`, `serializedEitherSchema`, `eitherSchema`, `serializedExitSchema`, `exitSchema`, `exitErrorSchema` | Use an existing Standard Schema. Keep wire data or hydrate a live result. A failed operation can parse successfully, including nested cleanup failures.         |
| `/diagnostics` • `named`, `createTrace`, `explain`, `formatTrace`                                                      | Label work without changing its type, capture bounded history, follow causes and render a timeline. A final exit alone cannot identify a still-pending release. |
| `/testing` • `schedule`, `checkSchedules`                                                                              | Replay one decision sequence or explore alternatives against an invariant. A single passing run says little about a race.                                       |

The [recount](nightmare-election.md) needs a live trace. The
[museum](nightmare-museum.md) needs a reproducible counterexample.

## What stays optional?

The default `/unplugin` export and its Bun, esbuild, Rollup, Rspack,
Vite and webpack entries adapt one [optimizer](optimizer.md) to each
build tool. The same program must run without it. Public types name
inferred outcomes, callbacks, options and observations so an extracted
helper can keep its contract. The private iterator used by a successful
outcome stays out of that contract.
