[← Nightmares](nightmares.md) · [Executable source](../examples/nightmare-viii.mts) · [Reading a trace](diagnostics.md)

# Nightmare VIII: The Office of Premature Congratulations

The mayor believes the first duty of an elected official is to thank the
electorate promptly. Last year the thank-you telegrams went out at 9.03 pm.
This year the polls close at nine and the mayor would like to find those
three minutes.

At 8.59 the Harbour, Hill and Heath vans are loaded. The returning officer
calls for a recount. Nobody has left the yard. So why does the duty clerk
have only 24 of the 36 telegrams?

```mermaid
flowchart TD
  Office[Dispatch office] --> Vans[Three vans in parallel]
  Vans --> Print[Three printers per van]
  Print --> Ribbon{Address 7?}
  Ribbon -->|First attempt| Replace[Replace ribbon and retry]
  Replace --> Pack
  Ribbon -->|Otherwise| Pack[Pack twelve telegrams]
  Pack --> Ready[Wait for all three vans]
  Ready -->|Clear to leave| Deliver[Deliver all 36]
  Ready -->|Recount| Recall[Calling van returns its sack]
  Recall --> Cancel[Cancel the two other routes]
  Cancel --> Clear[Second sack returned]
  Cancel --> Jam[Rear door jammed]
  Jam --> Inspect[Inspect the pending release]
  Inspect --> Pry[Recover last sack and bend crowbar]
  Clear --> Log[File incident report]
  Pry --> Log
```

## Count the sacks

Each route owns its sack. The crew empties it on delivery, so anything left
at release goes back to the office. Every fourth letter the loader pauses
for a turn. Each printer pool can get three letters ahead. The seventh
address on each route needs a fresh ribbon, giving the office 39 print
attempts and exactly 36 distinct envelopes.

Run the Harbour recount and read from the bottom up.

```sh
node examples/nightmare-viii.mts Harbour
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

[← Nightmares](nightmares.md) · [Replay a schedule](testing.md#concurrency)
