[← Nightmares](nightmares.md) · [Executable source](../examples/nightmare-election.mts) · [Reading a trace](diagnostics.md)

# The Office of Premature Congratulations

The mayor believes the first duty of an elected official is to thank the
electorate promptly. Last year the thank-you telegrams went out at 9.03 pm.
This year the polls close at nine and the mayor would like to find those
three minutes.

At 8.59 the Harbour, Hill and Heath vans are loaded. The returning officer
calls for a recount. Nobody has left the yard. So why does the duty clerk
have only 24 of the 36 telegrams?

## The last count before the door opens

| Van     | Last instruction            | Back at the office |
| ------- | --------------------------- | -----------------: |
| Harbour | Called the recount          |                 12 |
| Hill    | Cancelled, rear door jammed |                  0 |
| Heath   | Cancelled, sack returned    |                 12 |

The clerk needs to identify the missing sack **while the operation is
still running**. Waiting for the final error would mean waiting for the
clerk to find the van and open its door.

## Count the sacks

The office returns `office.forkAll({ Harbour, Hill, Heath })` directly to
`deadline`. A recount stops the other vans. The office still has to wait
for every driver to unload.

Each route owns its sack. The crew empties it on delivery, so anything left
at release goes back to the office. Every fourth letter the loader pauses
for a turn. Each printer pool can get three letters ahead. The seventh
address on each route needs a fresh ribbon, giving the office 39 print
attempts and exactly 36 distinct envelopes.

Run the Harbour recount. The program prints a live snapshot filtered to the vans and their releases, then the final report.

```sh
node examples/nightmare-election.mts Harbour
```

Find the running `release` in the pending list. Its start event points to
the owning `forkAll[1]`, the Hill van. The two cancellations both point
to Harbour's `Recount` failure. The driver has already stopped. The door
hasn't opened. The example holds it shut until the clerk has counted
exactly 24 envelopes and located the right van from the trace.

The crowbar bends on the way out. After the last twelve envelopes are
back, the office receives `Suppressed` with `Recount` as the primary error
and a single `Rejected` cleanup failure. Losing the recount would leave
the official explanation for cancelling an election as “Bent crowbar”.

The last lines come from [`explain`](diagnostics.md#which-failure-escaped).
The clerk can file them without knowing the order in which the vans parked.

```text
deadline #1 · failure
  "Recount" in "Harbour"
  Cancellation requests · 2
  Releases · 2 succeeded, 1 failed
  Release failed in "Hill sack"
```

## Audit the audit

Run the file without an argument for a quiet replay. All three routes take
a turn calling the recount. The next van in the rota always jams. A fourth
shift gets the all-clear and delivers every letter. The program runs each
shift with tracing off and on, comparing the complete outcome, attempts,
deliveries and returns. Every recording must finish with no pending work.

[Previous · The museum](nightmare-museum.md) · [Next · The ferry](nightmare-ferry.md)
