# Yeet roadmap

[Documentation](README.md) · [Concurrency](concurrency.md) · [Testing](testing.md)

Keep the runtime dependency-free and the optimizer optional. A change to a
public contract should come with an example, an inference check and a test
of the failure path. For shipped changes see the [release notes](https://github.com/organize/yeet/releases).

## Looking ahead

Keep durable workflows and distributed transactions in the application.
Beyond 0.17, revisit optimizer costs, simplify the public vocabulary and
decide which contracts are ready to keep through 1.0.

## [0.11 — See what happened and reproduce it](releases/v0.11.0.md)

### Diagnostics

- [x] [Trace](diagnostics.md) scoped work, cancellation, retries, acquisition
      and release. Follow causes, inspect live queues and export bounded history.
- [x] [Benchmark](benchmarks.md#diagnostics-under-load) latency, allocation
      and retained heap on Node and Bun.
- [x] [Compare 414 schedules](testing.md#concurrency) with tracing enabled
      and disabled. Follow a blocked release in [the election recount](nightmare-election.md).

### Scheduling and replay

- [x] [Check and replay schedules](testing.md#find-and-replay-a-race) through
      `@big-time/yeet/testing`, with inferred invariant failures and bounded search.
- [x] Explore worker and broadcast shutdowns. Shrink worker plans internally
      and [replay decisions](testing.md#replay-a-worker-schedule) alongside trace events.
- [x] [Sweep cancellation](testing.md#cancel-at-each-dependency-boundary)
      and preserve release failures when a group join is interrupted.

### Resources and optimization

- [x] Infer [returned release failures](concurrency.md#return-a-failure-from-release)
      through acquisition, cleanup, diagnostics and exit decoding. Keep void
      callbacks on the native disposal path.
- [x] Keep async generators on the runtime by default. Compare queued
      cancellation, effects, identity and outcomes with [experimental lowering](optimizer.md#async-steps).
- [x] [Measure wrapped attempts](benchmarks.md#wrapped-async-attempts) and
      remove the extra suspension in experimental lowering.

## [0.12 — The Museum of Unique Objects](releases/v0.12.0.md)

### P0

- [x] [Share dependencies across parallel acquisitions](concurrency.md#share-dependencies-across-parallel-acquisitions).
      Check cycles, late successes, typed cleanup and retry isolation.
      Replay duplicate ticket sales in [the museum](nightmare-museum.md).

- [x] [Compose reusable resources](concurrency.md#compose-reusable-resources).
      Infer acquisition and release failures, check partial acquisition and
      cancellation, and [compare direct and delegated acquisition](benchmarks.md#resource-composition).
- [x] [Shrink failing schedules](testing.md#shrink-a-failing-schedule).
      Support seeded inputs, preserve the invariant and retain both replays.
- [x] [Check async lowering](optimizer.md#async-steps) through cancellation,
      iterator unwinding, disposal and caller resumption. Keep it opt-in
      given the [promise counts](benchmarks.md#wrapped-async-attempts) and
      the limits of static operand analysis.

### P1

- [x] [Delegate async outcomes](composition.md#delegate-or-inspect)
      directly or await the same native promise. Check cancellation timing,
      optimizer parity and [allocation cost](benchmarks.md#delegating-parse).
- [x] [Join named inputs](concurrency.md#name-the-results) with `all` and
      `forkAll`. Infer each result and label traced children by key.
      Keep `collect` focused on ordered array partitions.
- [x] [Match every outcome](composition.md#match-every-outcome) after optional
      recovery. Infer handler arguments and the union of their results.

### P2

- [x] [Recover pending outcomes](composition.md#recover-selected-tags) with
      synchronous or asynchronous handlers.
- [x] [Describe disposable factories](concurrency.md#compose-reusable-resources)
      with automatic scoped cleanup.
- [x] [Separate delegated steps from item sequences](composition.md#delegate-or-inspect)
      in TypeScript without runtime markers.
- [x] [Partition independent inputs](composition.md#independent-inputs-with-all-and-collect)
      with `collect(inputs)`. Replace `collectAll(inputs)` with this spelling.
      The generator form still produces outcomes sequentially.

## [0.13 — The Second Evening Edition](releases/v0.13.0.md)

- [x] [Keep a winning resource alive](concurrency.md#keep-the-first-working-connection).
      Isolate caches, retain children and join late opens. [Measure the cost](benchmarks.md#speculative-acquisition)
      and check losers can be collected while the parent remains open.
- [x] [Control time and outcomes](testing.md#race-a-retry-against-a-deadline).
      Shrink timed choices and inputs. Replay expiry, failed release and
      retry under a deadline in [the newsroom](nightmare-press.md).
- [x] [Delegate each row](streams.md#delegate-work-for-each-row) and stop
      pulling after cancellation. Preserve finalizers and nested delegation.
- [x] Check [consumer inference](benchmarks.md#consumer-type-checking) for
      shared graphs and ordered failures. Check unused runners drop out of
      the [packed browser build](reference.md#bundle-size).

### Cohesion

[Choosing a runner](architecture.md#choosing-a-runner)

Try removing a step,
using a language feature or improving inference before adding an operation.

- [x] [Compare block and scope ownership](architecture.md#who-should-close-the-press).
      Exercise delegated generators, moved stacks and suspended finalizers.
- [x] [Follow a rejected row](recipes.md#follow-one-failure-through-an-import)
      through parsing, stream shutdown, disposal and a traced rerun.
- [x] Preserve the first observed failure when the first iterator close
      throws. Compare direct execution, stream callbacks and optimized code.
- [x] Reject live outcome returns at typed generator boundaries. Check
      extracted helpers in the examples, packed consumer and optimizer.
- [x] [Consume iterable outcomes](composition.md#ordered-fallback-with-firstof)
      and keep resumable checks for dependent domain decisions.
- [x] Check direct and composed acquisition against the same [ownership tests](../src/acquisition.test.ts)
      and [allocation benchmarks](benchmarks.md#shared-acquisition-rules).

### Ownership across boundaries

- [x] [Keep failed releases until delivery](concurrency.md#bounded-workers).
      Check every order of two failed releases and a loop break under retry.
- [x] [Finish suspended source finalizers](streams.md#closing-a-stream)
      before disposing the owner. [Measure delivery and early shutdown](benchmarks.md#reader-shutdown).
- [x] [Preserve stream cleanup on interrupted delegation](../src/ownership-laws.test.ts)
      through adapters, child tasks and nested scopes without widening ordinary exits.

### Delegation and inspection

- [x] [Expose acquisition and spawn as delegated steps](architecture.md#what-can-the-type-system-enforce).
      Check direct cursor calls in the packed declarations.
- [x] [Await promised success payloads](composition.md#when-a-success-contains-a-promise)
      across attempts and resource composition. Register cleanup against the
      original handle and compare runtime and optimized rejection mapping.
- [x] [Compare outcome selection and group ownership](concurrency.md#name-the-results)
      when a retryable refusal competes with a failed flush.

- [x] [Review the public exports](surface.md). Check branch narrowing and
      iterator visibility against the installed package on Node and Bun.

## [0.14 — Eleven milliseconds to midnight](releases/v0.14.0.md)

- [x] [Find a failure and a nearby passing run](testing.md#compare-a-failure-with-a-passing-run).
      Explore independent answers, try single changes before pairs and
      compare the two timelines in [the museum](nightmare-museum.md).
- [x] Check [complete paths](../src/schedule-search.test.ts) against a
      depth-first traversal and [measure retained search memory](benchmarks.md#schedule-search).
- [x] Use [Temporal durations](concurrency.md#deadlines-and-retries) at
      the same boundaries as milliseconds. Replay the last tick of
      [the night shift](nightmare-korvatunturi.md).
- [x] [Round-trip void outcomes](serialization.md#sending-a-void-result)
      and [declare each release failure once](serialization.md#scoped-results).
      Follow a stuck damper through [two evenings](nightmare-joulusauna.md).
- [x] Keep error tags visible in [extracted workers](streams.md#delegate-work-for-each-row).
      Test recovery diagnostics and replay through the installed package.

## [0.15 — Stop the Presses](releases/v0.15.0.md)

- [x] [Choose the owner at delegation](architecture.md#which-signal-owns-the-failure).
      Prepare a request in one scope and run it in another. Check that release
      failures and failed monitors reach the scope that started the work.
- [x] [Delegate resource descriptions directly](concurrency.md#compose-reusable-resources).
      Use the same builder entry point for synchronous and asynchronous
      generators. Exercise shared dependencies in [the museum](nightmare-museum.md)
      and competing leases in [the newsroom](nightmare-press.md).
- [x] [Remove the signal receiver from acquisition and spawn](concurrency.md#scoped-resources).
      Check the [installed declarations](../fixtures/package/consumer.mts)
      and keep a [child's published failure](../src/ownership-boundaries.test.ts)
      through the parent's final step, shutdown and typed release.
- [x] [Keep unread fork cleanup until delivery](concurrency.md#scoped-forks).
      Replay both orders of the wire refusal and the jam in [the press](nightmare-press.md#when-the-wire-is-busy).
      Check direct, extracted and shared acquisitions against the same
      [retry invariant](../src/ownership-laws.test.ts).
- [x] [Report blocked work in finally](architecture.md#what-can-a-failed-generator-still-do).
      Preserve the original failure, outer finalizers and typed releases.
- [x] [Stop a child at block exit](architecture.md#can-a-block-stop-a-child).
      Compare disposal, an explicit join and nested scope shutdown.
- [x] [Delegate descriptions without a wrapper](concurrency.md#compose-reusable-resources).
      Keep eager groups on their owner and claim a fork on the first pull.

## [0.16 — The Hotel That Checked Out Tomorrow](releases/v0.16.0.md)

Can a refactor leave the return value intact and charge a guest twice?
Compare what the caller sees and what actually happened at the desk.
The hotel runs the same night twice, once on paper and once on the new
terminal. Only the test controls the clocks and the bank.

- [x] [Keep cleanup failures in the result](releases/v0.16.0.md#who-pays-for-the-jam).
      Count a shared incident once across nested groups and preserve its cause over JSON.
- [x] [Join a fork explicitly](concurrency.md#scoped-forks).
      Return the fork directly from a scope or delegate to it inside a generator.
- [x] [Name dependency reads and answers](testing.md#which-printer-jammed)
      with `choose.at`. Reorder concurrent reads without moving the jam
      to the other desk. Check replay drift, repeated reads, shrinking
      and bounded search.
- [x] [Isolate generated inputs and observations](testing.md#can-the-first-run-spoil-the-second).
      Replay original, minimized and passing cases across Node and Bun.
      Check bounded search and first differences against [generated cases](../src/schedule-laws.test.ts).
- [x] [Compare two programs](testing.md#compare-two-programs-on-the-same-schedule)
      on the same schedule. Distinguish changed observations from replay
      drift, shrink failures and find a nearby passing schedule.
- [x] [Lose the reply after a debit](../src/acknowledgement.test.ts).
      Compare refusal before the write, delayed delivery and cancellation
      during cleanup.
- [x] [Generate nested ledger programs](../src/unplugin/transform.test.ts).
      Compare optimized and ordinary results, writes and cleanup order.
      Shrink the program on disagreement.
- [x] [Read a counterexample](testing.md#read-a-counterexample) without
      another run. Show the changed observation and the fork in the schedule.
- [x] [Compare three ways to hand off a lease](architecture.md#who-keeps-the-night-watch).
      Check monitor lifetime, one release and typed lock failures across
      cancellation. Keep the printer with reception across both shifts.
- [x] [The Hotel That Checked Out Tomorrow](nightmare-hotel.md). Reproduce
      a double booking and a double debit. Check the repaired midnight
      cutover against the paper ledger across 560 nights.

## [0.17 — No Refunds After Midnight](releases/v0.17.0.md)

The ferry sold its last cabin. The passenger never got a receipt. Did the bank
take payment? A scope can wait for the purser to close the books, but
someone still has to decide which entries to keep.

### P0 — What does a resource know when it closes?

- [x] [Keep commit in the body](architecture.md#why-does-the-purser-commit-in-the-body).
      A release cannot see the final exit it helps determine. Use a
      [nested scope](recipes.md#commit-after-the-ticket-prints) for work that
      must close successfully before commit. Test failed flushes and rollback
      against the public API.

### P1 — Let the caller use what the failure says

- [x] [Infer per-tag retry delays](concurrency.md#when-the-bank-tells-you-how-long-to-wait) for `Busy.retryAfter` and
      `RateLimited.resetAt`. Preserve the constant-delay path, cancellation
      during backoff, deterministic time and the veto on failed cleanup.
- [x] [Return an outcome directly](concurrency.md#start-a-scope) from
      `scoped`, `deadline` or `retry`. Check extraction through ordinary
      async helpers and `recover`. Keep primitive decisions narrow through
      `attempt` and `match` while leaving containers mutable.

### P2 — Can the rewrite keep its promises?

- [x] [Inline guarded recovery](optimizer.md#recovering-a-payment) and
      joins of fresh successes. [Measure](benchmarks.md#which-calls-are-worth-rewriting)
      immediate `match`, synchronous `all` and direct scope callbacks.
      Compare writes, decisions and teardown alongside return values.
- [x] [The Last Ferry Takes No Refunds](nightmare-manifest.md). Find a
      missing refund behind identical boarding failures. Check the repair
      across 96 sailings, including a printer jam during compensation.

### P3 — Release confidence

- [x] [Compare scope timings and allocations](benchmarks.md#scope-bodies-and-retry-policies)
      with 0.16 and measure constant and per-tag retry delays.
- [x] [Check the inferred types](benchmarks.md#recovering-a-batch-with-a-retry-policy)
      across mixed cache hits, pending misses, recovery and heterogeneous forks.
- [x] Fuzz recovery boundaries and compare the interpreted and optimized
      [last ferry](nightmare-manifest.md) across all 96 schedules in CI.
- [x] Share optimizer checks and emit each nested recovery handler once
      across immediate and pending dispatch.

## [0.18 — The Passport Office of Nowhere](nightmare-passport.md)

The clerk hands over a passport and waits for a stamp. The cashier needs
a payment receipt. Can each desk get the right answer after its work
closes, even if the office shuts during the last flush? Start with native
generators and existing scopes. Keep the experiment out of the public API.

- [x] **P0** [Reject sources](streams.md#when-the-producer-expects-a-reply) that need a
      reply when a sequence reader only calls `next()`. Check synchronous
      and asynchronous helpers, optional
      replies and [installed declarations](../fixtures/package/consumer.mts).
- [x] **P1** Return a manifest through an extracted generator. Compare
      native `next(reply)` with a scoped child that can refuse or fail to
      flush. Keep the stamp out of a cancelled office.
- [x] **P2** [Ask for a stamp](nightmare-passport.md#let-each-question-check-its-own-answer) and a payment
      receipt in one program. Preserve question and reply types through
      extraction and reject crossed answers. Compare with ordinary calls.
- [x] **P3** [Replay cancellation and failed releases](../examples/nightmare-passport.mts)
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
      against the previous runtime in [9,504 cases](../bench/fork-order.mts)
      per engine. Keep the ordinary cleanup observer.
