[Lab](README.md) · [Nightmares](nightmares.md) · [Source](rendezvous.mts)

# The Last Connection

The harbour has gone quiet. The railway has a train due at stop 5 in
minute 17. Can the dispatcher tell the shelter at stop 6 that nobody
will make it?

Try ending the conversation now. Both programs return success. Both
say the shelter is unreachable. The train arrives one minute later.

```sh
node lab/rendezvous.mts --dispatch
node lab/rendezvous.mts --dispatch --compact
bun lab/rendezvous.mts --dispatch
bun lab/rendezvous.mts --dispatch --compact
bun run check
```

## Two operators, one frequency

Each operator publishes improvements to the earliest known arrival at a
stop. Each starts with evacuees of its own. Neither has the other's
network. Each keeps a suspended generator for outgoing announcements
and a synchronous function for inspecting an incoming two-byte loan.

- **Rail** walks a queue of stops. A new arrival can reopen a stop the
  planner already visited. Yield the frequency after each improvement,
  even halfway through the list of tracks from one stop.
- **Sea** scans a departure board. Miss a sailing by a minute and the
  next one may be too late. Announce every improvement in a single burst
  before yielding the frequency.

The dispatcher knows nothing about tracks or sailings. The two
operators can change their inputs separately. Try two train speeds,
three departure times, two starting arrivals in port and either opening
speaker. All 24 combinations check the route against the timetable and
compare the two complete event logs.

Here's the express train with rail speaking first. Read `1@5` as
“we can reach stop 1 in minute 5.”

| Speaker | News      | What the other operator can now do                                                   |
| ------- | --------- | ------------------------------------------------------------------------------------ |
| Rail    | 1@5       | Catch the boat leaving in minute 6.                                                  |
| Sea     | 2@28, 2@9 | Improve the harbour's own arrival with that boat. Rail can now reach 3 by minute 12. |
| Rail    | 3@24      | Finish the original list of tracks from 0. Sea can offer a slow crossing.            |
| Sea     | 4@30      | Put stop 4 on the rail queue.                                                        |
| Rail    | 3@12      | Catch the sailing in minute 13.                                                      |
| Sea     | 4@15      | Improve the pending rail connection.                                                 |
| Rail    | 5@17      | The harbour has nothing more to send.                                                |
| Rail    | 6@18      | The shelter is reachable.                                                            |

With a slower train arriving at 1 in minute 8, the first boat is gone.
The shelter gets **33**. Move the harbour's own arrival at 2 from minute
28 to minute 7 and the answer returns to **18** without changing rail.

## What ends the conversation?

Give both operators permission to start. Both offers type-check. The
paired driver sees two sends and reports `Rejected(Error("No matching peer"))`.
It detaches both buffers without issuing either receipt. Tell both to
listen and the same defect arrives before the first loan.

Give exactly one operator the frequency. An `over` ends a productive
burst. A `quiet` says the speaker has exhausted its work and sent
nothing this turn. Two consecutive quiet turns finish the job.

That rule depends on **closed inputs**. A quiet operator can only get
new work from the other operator. A private load holds the frequency
until it settles. A waiting load can never count as quiet. The finite
timetable and strictly improving nonnegative arrival times bound the
number of updates, even on the track from 5 back to 1. A live feed
of new departures would need a different rule.

The broken rule stops at the first quiet turn. Both the loop and the
paired driver accept it with the same successful type.

```text
one quiet turn     Right([Infinity, { pier: 15 }])
two quiet turns    Right([18,       { pier: 15 }])
```

## A stop inside next()

Delete the ports. Keep the two planners unchanged. A loop advances
only the current speaker. Resuming the sender after a read is its
receipt. Leaving the block disposes both native generators and runs
the lender's `finally` without acknowledging the loan.

The first version checked cancellation at the top of the loop.
Calling `next()` runs someone else's code. Let rail cancel as it
prepares its second announcement.

```text
one check    lend rail 3@24 → stop → read sea 3@24 → free rail 3@24
two checks   lend rail 3@24 → stop → free rail 3@24
```

The final exits are identical, even when both logs fail to close.
The paired driver already checks before delivery. The loop needs the
check on both sides of the pull.

```ts
function* pull(s: ScopeSignal, speaker: Station<unknown, unknown>) {
  s.throwIfAborted()
  const next = speaker.send.next()
  s.throwIfAborted()
  if (next.done) return yield* left(abandoned)
  return next.value // next.value: Packet | (() => Promise<void>)
}
```

A reader can also cancel or refuse during inspection. Return its
`Left` immediately. On success the next trip around the loop checks
the owner before the lender can run again. In the paired version,
disabling the receipt check lets the sender acknowledge a rejected
arrival. The test replays all six extra reads or acknowledgements
against the repairs, three in each direction.

## Who is still on the air?

The 56 schedules cover both opening speakers, clean and failing logs,
and the following incidents. The test checks the exits independently
of the comparison between implementations.

| Incident                                  | Required observation                                                                                                   |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Rail refuses stop 4 or sea refuses stop 3 | Keep `TrackClosed` or `PortClosed` and every earlier receipt. Free the refused loan without a receipt.                 |
| Stop during a pull or read                | No later delivery or acknowledgement. Detach the last buffer.                                                          |
| Stop during either private load           | Wait for that load to settle. Close both radios before reporting `Aborted`.                                            |
| Harbour leaves mid-burst                  | Report `Abandoned`. A missing turn marker cannot complete the job.                                                     |
| The timetable load throws                 | Preserve `Rejected("blackout")`.                                                                                       |
| Both logs fail                            | Flush sea before rail. Report `LogFull`, then `LogWet` in acquisition order. Keep any primary failure in `Suppressed`. |
| Stop during a flush                       | Finish both releases. The scope has already decided its primary result.                                                |

## Constitutional verdict

**Keep the rendezvous local for 0.18.** It caught a real cancellation
mistake. It also rejects crossed endpoints carrying identical payloads.
The neutral loop has no endpoints to cross and puts the two signal
checks in one place. Both reject an async reader. Both preserve the
same inferred exit, including a possibly unknown arrival at the pier.

```text
Exit<
  Abandoned | TrackClosed | PortClosed,
  readonly [number, { pier: number | undefined }],
  LogFull | LogWet
>
```

The decisive deletion kept both independent algorithms, their suspended
helpers and the scope owning the radios. It removed the extra message
matching, receipts and peer registrations. [Measure the whole
journey](benchmarks.md#the-last-connection). Neither implementation
proves that a reader kept no alias, that a load will settle or that
the application chose a sound stopping rule.

The limit of this example is precise. A receiver can copy two numbers
and decide synchronously. An operator can then suspend inside its own
outgoing work. An operator that must initiate a second transfer **before
it can accept the first** would break that split. The current receipt at
the receiver's next suspension would also be too early for that contract.
