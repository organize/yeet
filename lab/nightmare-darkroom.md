[Lab](README.md) · [Nightmares](nightmares.md) · [Source](rendezvous.mts)

# The Last Negative

The photographer lends the printer the last negative of frame 42.
The printer develops it and sends back a proof of frame 43. The
photographer refuses the proof. The printer prints it. Then the press
jams.

The final exit says `WrongFrame` with a suppressed `Jam`. Every word
of it is true. Where is the evidence that the photograph was printed?

```sh
node lab/rendezvous.mts --nightmare
node lab/rendezvous.mts --nightmare --compact
bun lab/rendezvous.mts --nightmare
bun lab/rendezvous.mts --nightmare --compact
```

The incident runs beside the [typed ports](coroutines.md#c1--give-both-peers-a-say)
so it can use both implementations directly. The second run on each
engine selects the [one-shot iterators](coroutines.md#c5--one-object-for-four-roles).

## When is a receipt good?

The photographer sends a borrowed byte array and waits for a proof.
The printer receives the array, checks it, copies the frame number and
parks on a developing bath. The photographer can now detach the buffer.
The program checks that the view has zero bytes **before** the bath
starts. Once the bath settles, the printer sends a proof and waits
for the photographer's decision.

```ts
function* shoot<F extends PortId, P extends PortId>(
  room: Room,
  camera: Out<F, Uint8Array> & In<P, Proof>,
) {
  {
    using negative = borrow(room)
    yield* camera.send(negative.view)
    room.log.push('accepted')
  }
  const answer = yield* camera.receive() // answer: { frame: number }
  return yield* verify(room, answer.frame)
}
```

The program has two different kinds of receipt. The ticket proves
that the intended receiver claimed this exact offer once. The receiver
still has the rest of its synchronous turn to refuse. In the broken
driver, the following two lines suffice to print the wrong proof.

```ts
x = a.next(r) // x: the photographer's next suspension, possibly Left
y = b.next(l) // the printer takes its ticket and continues past send
```

The repair checks the scope signal and looks for a delegated `Left`
between those calls. Either event withholds the ticket. A normal wait
ends the loan and allows the sender to continue. The printer must make
a copy of anything it needs after that wait.

| What happened during the receiving turn | Extra event in the unchecked run | Primary failure |
| --------------------------------------- | -------------------------------- | --------------- |
| The lights came on during inspection    | `accepted`                       | `Aborted`       |
| The printer refused the negative        | `accepted`                       | `Unprintable`   |
| The photographer rejected frame 43      | `print`                          | `WrongFrame`    |

All three broken runs have the **same final exit** as their repaired
counterparts. The test compares event logs, saves the failing decisions
and replays each against the repair. For the rejected proof, the end of
the log changes from `verify → print → flush → jam → joined` to
`verify → flush → jam → joined`.

## Give the scope both peers

The local adapter accepts two factories. It registers each cursor with
`acquire` before the first pull. The scope owns both cursors through
the [wait loop](coroutines.md#c2--wait-only-on-a-miss). The caller
chooses where to delegate. As of [C7](coroutines.md#c7--who-can-talk-to-whom),
the driver gets its signal from the first `acquire`. [C8](coroutines.md#c8--when-does-the-loan-end)
also closes both peer frames as the driver exits. Otherwise a resource
acquired inside a peer could close before the peer's last reader.

```ts
const visit = scoped(room.c.signal, async function* () {
  const opened = yield* press(room) // opened: Room
  return yield* meet(
    () => photographer(opened),
    () => printer(opened),
  )
})
```

The executable also wraps each peer to count closures. The inferred
exit is checked in both directions, including after extraction into
a fork. In the notation below the names stand for the tagged errors
in the example.

```ts
type Result = Exit<
  Unprintable | WrongFrame | Abandoned,
  readonly [number, { developed: number }],
  Jam
> // Jam: a release error
```

- A helper can delegate `left(veto)` or `left(bad)` from either peer.
  Private waits and refusals cannot satisfy a missing port. Returning a
  live outcome as an ordinary peer result fails the type check.
- The printer can finish after development without sending the proof.
  The photographer is still parked on a receive. The driver reports
  `Abandoned` and closes the photographer without inventing a reply.
- A cancelled bath still owes a join. A separate probe cancels a
  pending read and then rejects it. The signal's own reason adds no
  second failure. A distinct rejection survives alongside `Aborted`.
- Cleanup calls `return()` again if a finalizer suspends. Calling
  `next()` could acknowledge a message during shutdown.

A separate run refuses the negative and breaks all three releases.
The printer yields a failed step while closing. Its outer finalizer
still runs. The photographer releases the negative and its shutter
throws. The press jams. The test checks the exact order of effects.

```text
lend → inspect → spill → drained → free → shutter → flush → jam
```

The primary remains `Unprintable`. Yeet reports the shutter exception
and the failed step encountered during forced closure as `Rejected`
causes. The press registered a typed release, so its `Jam` remains a
domain value. The three incidents appear once each, in acquisition
order. A jam after ordinary success produces `CleanupFailed`.

## Who owns the flush?

The control uses one scope, a `using` block and direct calls to the
same inspection and verification helpers. It checks cancellation and
handles the missing proof explicitly. The scheduler varies the printer's
decision, the release outcome and the timing of the lights. It checks
the full exit and the order of effects across **32 schedules**. The
direct program and the rendezvous agree. Run both as a single child
of a waiting parent and they agree again on all 32.

Changing the owner changes one important observation. Replay this trace.

```text
lend → inspect → free → flush → cancel → close → joined
```

| Where the conversation runs         | What the caller sees | If the press also jams         |
| ----------------------------------- | -------------------- | ------------------------------ |
| Directly in the caller's scope      | `Unprintable`        | `Unprintable` with `Jam`       |
| Inside a fork the caller is joining | `Aborted`            | `Aborted` with `Rejected(Jam)` |

The direct scope already chose its primary before release began.
The parent waiting for a child can still be cancelled while the child
flushes. The interrupted child's cleanup crosses the join once.
The ordinary program reproduces the same difference. A driver that
silently introduced a fork would change the caller's answer.

## Constitutional verdict

**A checked handoff earns a place between independently written peers.**
The driver enforces one rule in both directions. A sender cannot
continue past `yield* send(...)` when the receiver refuses or cancels
during that turn. Neither peer needs to know which helper on the other
side can refuse. A genuine ticket alone missed all three incidents.

For a single author writing this fixed conversation, the direct scope
keeps the same guarantees with less machinery. The evidence supports a
small, delegable rendezvous for independent peers. Ownership, child
creation and release accounting stay with existing scopes.

The experiment stays local. It still starts waits serially, cannot
prove protocol order or stop a peer retaining a borrowed view, and
cannot resolve the [mutual wait](nightmare-ministry.md) by itself.
None of those decisions belongs in an implicit scheduler.
