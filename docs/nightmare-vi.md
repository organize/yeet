[← Nightmares](./nightmares.md) · [How a child stops its parent](concurrency.md#start-a-child-with-typed-failures)

# Nightmare VI: The Printer Lost Its Lease

The Ministry of Paperless Government has ordered 10,000 copies of
“How to cancel a print job.” The instructions are in the queue on
printer 7. Anyone who knows how to stop it is invited to come forward.

[Read the executable source.](../examples/nightmare-vi.mts)

## The Official Seal

The fax opens with a line that reads `not even the right ministry`.
The queue counts one `ParseError` and moves on. Every subsequent line
is a valid order bearing the official seal, 🏛️. The fax sends the first
byte of the building, pauses, then sends the rest of the building.

`ndjson` runs with `fatal: true` and a 128-byte line limit. Each worker
checks the seal before opening a tray. A decoder that treated each
chunk as a complete string would have a constitutional problem here.

## Three Witnesses

Only the lease holder may put ink on paper. A task started with
`signal.spawn` renews the lease while `forkEach` gives three workers
their own scopes. Nobody joins the renewal handle. A failure there
still brings the entire print run to a halt.

The renewer waits for all three workers to report their whereabouts.
The ministry can now reproduce the incident at will.

| Page | When the lease is lost                | During shutdown                                                                                |
| ---- | ------------------------------------- | ---------------------------------------------------------------------------------------------- |
| 1    | Holding a tray, waiting for ink       | The final abort check prevents a write. The ink drain blocks during release.                   |
| 2    | Waiting for a tray to open            | The tray opens **after** cancellation. Its owner releases it without handing it to the worker. |
| 3    | Running an encoder in a nested `fork` | The encoder wakes on cancellation and refuses to park.                                         |

All three trays open and all three are released exactly once. Only
workers 1 and 3 ever get to use theirs. The manifest closes, renewal
stops, and the printer closes last. Every later touch of the printer
would trip a counter. It stays at zero.

## The Technician Disputes the Minutes

Take a manifest that starts **3, 2, 1**. The lease is lost. The
technician sees the ink drain fail first and the encoder fail second.
The printer then jams during rollback.

Here is what the ministry files under `Suppressed`.

| Field           | Incident                             |
| --------------- | ------------------------------------ |
| `error`         | `LeaseLost` on printer 7             |
| `suppressed[0]` | `Rejected` — Encoder refused to park |
| `suppressed[1]` | `Rejected` — Ink drain blocked       |
| `suppressed[2]` | `Rejected` — Rollback jammed         |

Both accounts are accurate. The technician records the order of failure.
The incident report lists worker defects in manifest order, followed by
the outer printer's release failure. Page 2 has contributed no paperwork,
an achievement the ministry has asked us to acknowledge.

## Thirty-Six Ways to Print Nothing

The program tries all six orders of the first three pages and forces
each of the two worker defects to happen first in turn. It repeats
those twelve schedules for each of three reasons to stop.

| Intervention                          | Primary failure                                |
| ------------------------------------- | ---------------------------------------------- |
| Renewal returns a domain failure      | `LeaseLost` on printer 7                       |
| Renewal throws                        | `Rejected` with cause `Lease server unplugged` |
| The renewer aborts the parent request | `Aborted` with reason `Fire drill`             |

Every time, the program checks both accounts, counts zero inked pages
and leaves 9,997 valid orders unread.

There is one outstanding objection. An unplugged printer could produce
equally good figures. With a healthy lease the ministry orders a smaller
edition. All 60 copies of “How to cancel a print job” come out.

## Run it

```sh
node examples/nightmare-vi.mts
bun examples/nightmare-vi.mts
```

---

[← Nightmares](./nightmares.md)
