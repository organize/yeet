[Lab](README.md) · [Nightmares](nightmares.md) · [Source](rendezvous.mts)

# The Seal That Needed Its Own Proof

The photographer has the archive key. The lab needs a seal to issue a
proof. The archive clerk needs the key to issue a seal. The photographer
has promised to hand over the key as soon as the proof arrives.

Two receipts have already come back. Who can make the next move?

```sh
node lab/rendezvous.mts --nested
node lab/rendezvous.mts --nested --compact
bun lab/rendezvous.mts --nested
bun lab/rendezvous.mts --nested --compact
bun run check
```

The [experiment](rendezvous.mts) runs beside the original
[darkroom](nightmare-darkroom.md). Both port implementations run the
same two conversations.

## Four receipts

| Sender       | Message           | Receiver     | What lets the sender continue                                                         |
| ------------ | ----------------- | ------------ | ------------------------------------------------------------------------------------- |
| Photographer | Borrowed negative | Lab          | The lab copies frame 42 and yields the request to enter the archive.                  |
| Courier      | Frame number      | Clerk        | The clerk accepts the request and parks for the key.                                  |
| Clerk        | Seal              | Courier      | The courier checks the serial and accepts the seal.                                   |
| Lab          | Proof             | Photographer | The photographer checks the frame and accepts the proof. Only then can the lab print. |

Only the lab needs to know about the inner conversation. It delegates
the archive through [C8's lazy request](coroutines.md#c8--when-does-the-loan-end).
The inner `file` function builds a second `meet` with its own courier and
clerk. The lab chooses where to run it.

```ts
const view = yield * lab.receive()
const copy = view[0]! // copy: number
function start() {
  assert.equal(view.byteLength, 0)
  return file(copy)
}
const [n] = child ? yield * during((s) => s.fork(start)) : yield * during(start)
yield * lab.send(image(n))
```

The outer send has already finished and the photographer has detached
the negative when `start` runs. The copy survives. A missing seal
strands the courier, so the inner driver reports `Abandoned`. The lab
never resumes to offer a proof. The outer driver propagates the same
failure without adding another abandonment.

## Break one check at a time

The repaired ordinary program uses the same acquisitions and the same
choice of owner. Its author checks the signal after the stamp, seal
inspection, archive join and proof inspection. The two drivers perform
those checks as they resume the peers.

The test deliberately removes checks and saves the first differing
schedule in each case. Replaying it against the repair removes exactly
the extra events below. **Every broken run has the same exit as its
repair.**

| Incident                                     | Extra events in the broken program |
| -------------------------------------------- | ---------------------------------- |
| The courier refuses a forged seal            | seal ack                           |
| Cancellation during seal inspection          | seal ack                           |
| The photographer refuses the wrong proof     | proof ack → print                  |
| Cancellation during proof inspection         | proof ack → print                  |
| Cancellation while the archive child flushes | archive returned → inspect proof   |

The last mistake was in the ordinary program. The child had already
decided to succeed when cancellation reached the parent. Its release
finished and the waiting lab inspected the proof before checking the
parent. Moving `s.throwIfAborted()` immediately after the delegated join
closed that gap. The nested driver already checks there.

## Which owner can prevent a print?

Replay one successful inspection followed by a spill in the archive.
Both exits say `CleanupFailed` with one `Spill`.

```text
shared   seal ack → archive returned → inspect proof → proof ack → print → flush archive → Spill
child    seal ack → flush archive → Spill
```

With a shared scope the archive belongs to the press until the whole
job ends. The child owns its own release, so the lab must wait for that
release before getting a successful return. Choose the child if a
failed close must stop the lab. If publishing the seal requires a
successful write, put that write in the body before sending the seal.
Neither owner can retract an earlier receipt.

Now make both releases fail. The archive always flushes before the
press. The report order follows the ownership boundaries.

| Incident                                          | Shared scope                        | Archive child                           |
| ------------------------------------------------- | ----------------------------------- | --------------------------------------- |
| Forged seal                                       | `Forged` with `Jam`, `Spill`        | `Forged` with `Spill`, `Jam`            |
| Stop while stamping                               | `Aborted` with `Jam`, `Spill`       | `Aborted` with `Rejected(Spill)`, `Jam` |
| Stop while flushing the archive after a good seal | `CleanupFailed` with `Jam`, `Spill` | `Aborted` with `Rejected(Spill)`, `Jam` |

A single scope reports typed release failures in acquisition order.
An ordinary child join delivers its own report before the press adds
its jam. An interrupted join transfers the child's cleanup as a defect
once. The shared scope has already fixed its primary outcome by the
time it starts flushing.

## Two receipts and no progress

With the key withheld, both the ordinary program and the paired peers
stop at the same dependency cycle, with either owner.

```text
photographer waits for proof → lab waits for archive → courier waits for seal
          ↑                                                   ↓
          └────────────── clerk waits for photographer's key ─┘
```

The scheduler reports `Blocked` with no enabled decisions. In this
closed experiment only the photographer can provide the key. In an
open system the same observation could mean pending external input.
No wall-clock timeout or runtime cycle detector decides the result.

The scheduler requests shutdown. The clerk listens to its actual
owner's signal and stops waiting. Here is the full trace with both
releases failing.

```text
open press → copy → negative ack → open archive → inspect request → request ack
→ need key → stop waiting → flush archive → Spill → flush press → Jam → joined
```

The test checks the scheduler's blocked result and the program's
eventual aborted exit separately. It checks all four peer finalizers,
both releases and the two suppressed causes. No seal or proof receipt
appears during shutdown.

**Move the key to the negative receipt.** The photographer can do
that before waiting for a proof. Changing only that dependency lets
the clerk issue a seal, even with both release failures still enabled.
With clean releases the same change gets frame 42 printed.

## Constitutional verdict

Each owner passes 104 schedules against an independent check of events
and exits, then matches the ordinary program on the same decisions.
[C11](coroutines.md#c11--what-earns-a-public-contract) also queues a
microtask inside inspection, between those named scheduling points.
That probe distinguishes two programs that agree here.

The cases cover a faded request, missing or forged seal, wrong proof,
cancellation at either inspection and cancellation racing the stamp
or either release.

The compiler checks both exits. The inner pair returns two numbers and
can report `Faded`, `Forged` or `Abandoned`, with `Spill` in release.
The outer result keeps its own tuple and adds `WrongFrame` and the
press release. An inner receive cannot answer an outer send.

```ts
type Report = Exit<
  Faded | Forged | Abandoned | WrongFrame,
  readonly [number, { printed: number }],
  Spill | Jam
> // Report: outer results with failures from both levels
```

Under Articles II and IV the inner protocol stays private and its
failures survive extraction. Article III leaves the lifetime choice
with the lab. The key dependency belongs to the application. Neither
nesting nor a fork supplies missing information. The existing local
adapter handled both levels without a new driver or export.
