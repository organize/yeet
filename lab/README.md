# Yeet lab

This directory preserves the research behind 0.18. The experiments
use repository internals and are outside the public API. The package
ships the production implementation in `dist`.

## Decision

**Keep the sequence check and fork changes. Close the coroutine study.**
A driver can check the identity of a message. The application decides
when a loan ends and when a receiver has accepted the work. The
[final experiment](nightmare-palette.md) needed both decisions even
with checked receipts. A callback in an existing scope preserved them.

| Record                                                                                        | What changed                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`ec1cd41`](https://github.com/organize/yeet/commit/ec1cd41471f9a2929ac23bb2835aaa50d547cca7) | [Pull-only readers](../src/iteration.ts) reject generators requiring a reply. [Consumer tests](../fixtures/package/consumer.mts) check the published types.                                                        |
| [`ecfa98c`](https://github.com/organize/yeet/commit/ecfa98cc278f53bceff46c61e7587058e075e245) | [Delegation](../src/delegable-promise.ts), [tasks](../src/scope-task.ts) and [scopes](../src/scope.ts) allocate less. The [order comparison](benchmarks.md#keeping-the-same-turns) uses `67a1512` as its baseline. |
| [`ce77fe9`](https://github.com/organize/yeet/commit/ce77fe94cd31aaaff7aa9b6a98bde7a3f6aa1497) | Original passport and telegram experiments and fork measurements. This was the library revision used for the subsequent coroutine investigation.                                                                   |
| [C0–C13](coroutines.md)                                                                       | Local driver, typed ports, counterexamples and deletion tests. No production source changes.                                                                                                                       |

The [incidents](nightmares.md) reproduce failures. The [measurements](benchmarks.md)
record the workload, environment and commands. The [recipes](recipes.md)
exercise the alternatives against the built package.

## Reproduce

From the repository root with Node 26 and Bun 1.5 installed, run

```sh
bun install --frozen-lockfile
bun run build
bun run check
node lab/check.ts
node scripts/test-docs.ts --lab
```

The check runs the probes on Node and Bun with both port implementations.
Timing and compiler measurements are separate. To reproduce a historical
observation, check out the commit containing that observation first.
Running on a later revision tests the current implementation.

## [0.18 — The Passport Office of Nowhere](nightmare-passport.md)

The clerk hands over a passport and waits for a stamp. The cashier needs
a payment receipt. Can each desk get the right answer after its work
closes, even if the office shuts during the last flush? Start with native
generators and existing scopes. Keep the experiment out of the public API.

- [x] **P0** [Reject sources](../docs/streams.md#when-the-producer-expects-a-reply) that need a
      reply when a sequence reader only calls `next()`. Check synchronous
      and asynchronous helpers, optional
      replies and [installed declarations](../fixtures/package/consumer.mts).
- [x] **P1** Return a manifest through an extracted generator. Compare
      native `next(reply)` with a scoped child that can refuse or fail to
      flush. Keep the stamp out of a cancelled office.
- [x] **P2** [Ask for a stamp](nightmare-passport.md#let-each-question-check-its-own-answer) and a payment
      receipt in one program. Preserve question and reply types through
      extraction and reject crossed answers. Compare with ordinary calls.
- [x] **P3** [Replay cancellation and failed releases](nightmare-passport.mts)
      across 26 schedules. Compare issued documents and final exits, then
      force a finalizer to suspend during shutdown.
- [x] **P4** [Measure allocations, suspension and type checking](benchmarks.md#passport-office)
      against handwritten JavaScript and direct forks. Compare synchronous
      and asynchronous producers. [Keep the driver local](nightmare-passport.md#is-a-new-operation-worth-it)
      and retain the sequence type check.
- [x] **P5** [Give the host control](nightmare-telegram.md) of each
      turn. Borrow a page, handle short writes and replay a duplicate
      acknowledgement. Compare callbacks and synchronous generators on
      48 schedules. Keep command identity in the adapter.
- [x] **P6** [Count fork promises and ticks](benchmarks.md#fork-suspension).
      Exercise direct returns, local inspection and delegation. Race a
      shorter cursor against a sibling before changing the runtime.
- [x] **P7** [Reduce fork allocations](benchmarks.md#keeping-the-same-turns)
      while preserving suspension. Compare exits, ticks and release order
      against the previous runtime in [9,504 cases](fork-order.mts)
      per engine. Keep the ordinary cleanup observer.

### The Ministry of Interrupted Conversations

**Closed for 0.18.** Two generators can choose when to resume one another.
The application still decides when a loan ends and what counts as
acceptance. [Keep the recipes and tests](coroutines.md#what-goes-into-yeet).
The rendezvous remains an experiment.

- [x] **C0** [Transfer control](transfer.mts) between native
      generators. Compare an ordinary loop, test a long relay and check
      how suspended participants close.
- [x] **C1** [Meet at a typed port](rendezvous.mts). Infer both
      peers' requirements and return values through extracted helpers.
      Check crossed replies, short reads and early departures.
- [x] **C2** [Wait only on a miss](coroutines.md#c2--wait-only-on-a-miss).
      Transfer cleanup once and run ready peers in the first continuation.
      [Measure promises, allocations and ticks](benchmarks.md#coroutine-handoffs)
      across 64 handoffs with zero, one, four or 32 waits.
- [x] **C3** [Connect both lines](nightmare-ministry.md). Reproduce
      serial startup deadlock, mutual silence and abandonment. Compare
      native cleanup with scoped forks across 40 schedules, including
      cancellation during a failing release.
- [x] **C4** [Compare the same 32 round trips](benchmarks.md#coroutine-alternatives)
      using callbacks, iterators, typed ports, promises, async generators
      and Yeet forks. Measure allocations, promises, ticks and type checking.
      [Keep the driver local](coroutines.md#c4--does-yeet-need-a-coroutine-operation).
- [x] **C5** [Shrink each handoff](coroutines.md#c5--one-object-for-four-roles).
      Keep fresh identities, reject replay and preserve the receiver's
      turn through failure and cleanup. [Measure the remaining gap](benchmarks.md#compact-rendezvous)
      against one iterator, including the cost of checking the driver.
- [x] **C6** [Take the last negative into a scope](nightmare-darkroom.md).
      Withhold acknowledgements on refusal and cancellation, detect an
      abandoned proof and join failed cleanup. Replay the same 32 schedules
      directly and in a child. [Decide what the rendezvous owns](nightmare-darkroom.md#constitutional-verdict).
- [x] **C7** [Try five ways to pair the peers](coroutines.md#c7--who-can-talk-to-whom).
      Cross wires carrying identical payloads. Replay the darkroom and
      catch a race loser acknowledging an offer after cancellation.
- [x] **C8** [Separate a receipt from permission to print](coroutines.md#c8--when-does-the-loan-end).
      Delegate `acquire`, `attempt`, `recover` and `fork` from both peers.
      Check 70 traces and close suspended readers before their handles.
- [x] **C9** [Give each conversation its own lifetime](coroutines.md#c9--how-long-does-a-conversation-live).
      [Track peers and reels](benchmarks.md#conversation-lifetimes) across
      2,048 exchanges in one service. Interrupt 128 releases and verify
      cleanup before the next exchange.
- [x] **C10** [Take a proof to the archive](nightmare-seal.md).
      Nest two conversations, check four receipts and replay 104 schedules
      per owner. Interrupt both levels and break a cycle by moving the key.
- [x] **C11** [Keep the rendezvous local](coroutines.md#c11--what-earns-a-public-contract).
      Delete the paired drivers for the fixed archive protocol. Compare
      [whole jobs](benchmarks.md#the-archive-contract) and test queued
      cancellation. [Keep a synchronous decision and receipt together](recipes.md#keep-a-synchronous-decision-and-its-receipt-together).
- [x] **C12** [Give two independent operators one frequency](nightmare-connection.md).
      Compare 24 timetable combinations and 56 schedules. Catch a stop
      inside `next()` and a successful but incomplete journey.
      [Keep the rendezvous local](nightmare-connection.md#constitutional-verdict).
- [x] **C13** [Lend a palette slot before accepting the map](nightmare-palette.md).
      Keep both loans live through the last read. Replay 22 schedules
      against an ordinary callback and [close the investigation](nightmare-palette.md#constitutional-verdict).
