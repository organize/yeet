[Lab](README.md) · [Nightmares](nightmares.md) · [Source](nightmare-ministry.mts)

# The Ministry of Interrupted Conversations

A caller wants confirmation of number 42. The clerk has the stamp.
The switchboard connects them only when both receivers are off their
hooks. The recording must flush before either party gets a message.

At five the ministry closes. The clerk receives 42 at five past.
The caller receives confirmation. The office insists it cancelled
the call. Which event let the messages through?

```sh
node lab/nightmare-ministry.mts
bun lab/nightmare-ministry.mts
```

## Lift both receivers

The [C2 driver](coroutines.md#c2--wait-only-on-a-miss) starts one wait
at a time. Try this with the switchboard.

```ts
async function serial(board: Board, signal: AbortSignal) {
  for (const end of ['caller', 'clerk'] as const) {
    try {
      const heard = await board.dial(end, signal) // heard: boolean
      if (!heard) return
    } finally {
      await board.release(end)
    }
  }
}
```

The caller's promise needs the clerk to lift the other receiver. The
loop cannot reach the second iteration. The [rendezvous example](rendezvous.mts)
also runs this dependency through two actual `Pause` instructions,
then checks a joint start against the same connection.

The [Nightmare](nightmare-ministry.mts) specializes the
driver to two synchronous generators parked on independent dial
operations. Each yields its message, a start function and a release
function. Once both lines have closed successfully, the driver hands the
number to the clerk and the confirmation to the caller in one turn.

## Three ways to hear silence

| What happened                                | Who is stuck | What breaks the wait                              |
| -------------------------------------------- | ------------ | ------------------------------------------------- |
| The caller starts first and the driver waits | Caller       | Start both operations before awaiting either      |
| Both insist on hearing hello first           | Both         | Change the protocol or cancel both                |
| The caller leaves without speaking           | Clerk        | Signal the abandoned clerk, then join its release |

The test scheduler reports `Blocked` when the program is unfinished and
there is no enabled decision. In these closed scenarios we know which
dependency is missing. In a program with external I/O the same report
could mean an event outside the scheduler's control.

For each blocked run the scheduler requests shutdown. The assertions
check the log after that request. In the mutual greeting cycle both
owners stop both waits, close the two lines and unwind both generators.
No wall-clock timeout decides whether the test passes.

## Who wakes the clerk?

The native driver starts both calls, links the parent and sibling signals
with `AbortSignal.any`, and owns each line with `await using`. It observes
abandonment as each operation settles. Removing that observer strands
the clerk inside `Promise.allSettled`. The caller has already left and
the clerk will wake only on abort.

The Yeet driver registers each line with `acquire`. A hang-up returns
`left(gone)`. The group stops the other child on failure and joins both
releases before reporting its exit.

```ts
function yeet(board: Board, a: Dial<Caller>, b: Dial<Clerk>) {
  function listen<T>(pending: Dial<T>) {
    return async function* (s: ScopeSignal) {
      const line = yield* acquire(() => pending, {
        async release(line) {
          return (await line.release()) ? left(jam) : right(undefined)
        },
      })
      if (!(await line.start(s))) return yield* left(gone)
      return line.message // line.message: T
    }
  }
  return scoped(board.signal, (s) => s.forkAll([listen(a), listen(b)]))
}
```

The program checks the inferred `Exit<Abandoned, [Caller, Clerk], Jam>`.
The caller and clerk retain different message types through the join.
The scope cannot decide who says hello first.

## Replay the last call

The controller releases the clerk, the caller, cancellation and finally
the recorder flush. Both dial operations heard an answer. The native
driver that treats those two answers as permission to resume gets this
wrong.

| Driver           | After the caller's line closes         | Exit    |
| ---------------- | -------------------------------------- | ------- |
| Unchecked native | cancel → close clerk → deliver to both | Right   |
| Repaired native  | cancel → close clerk → finish both     | Aborted |
| Yeet             | cancel → close clerk → finish both     | Aborted |

The repair checks the parent's signal just before delivery. No await
separates that check from the two calls to `next`. The driver uses
`return()` to close suspended peers on failure. Passing a dummy answer
would let the interrupted work run.

## When the recorder jams

A jam after two successful reads produces `CleanupFailed`. A jam while
stopping the clerk after abandonment or cancellation produces
`Suppressed`. The primary failure remains visible. The interrupted
child's cleanup crosses the join once as `Rejected(Jam)`.

The comparison checks the full serialized exit and event order across
**40 schedules**. It varies caller departure, recording failure, whether
the office closes and the order of the enabled gates. The three blocked
cases run separately. The audit requires both releases before delivery,
one close per line and no delivery after cancellation.

**Keep the ownership in existing scopes.** For this pair the application
knows when both calls can start. Native JavaScript can keep the same
guarantees with explicit sibling cancellation, cleanup accounting and
a delivery check. Yeet already provides the group and cleanup machinery.
A general coroutine scheduler would still need a policy for dependencies
and deadlock. The [cost comparison](benchmarks.md#coroutine-alternatives)
measures what happens when the whole conversation fits in one child.
