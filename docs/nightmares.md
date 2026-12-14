[Guide](README.md) · [API reference](reference.md)

# Nightmares

A Nightmare is an executable incident report. Give several parts of yeet
a job to do together, then arrange for something to go wrong at the least
convenient moment. A little institutional absurdity helps.

New to Yeet? Start with [the expense report](nightmare-i.md).
For a smaller question about cleanup, try [the shared connection](nightmare-ii.md).
For a full shutdown, restart and audit, [the ferry](nightmare-vii.md) sails
twice a year, both times on the same evening.

Each report links to its executable source. [Run a case](#run-them) to see
what actually happened before reading the post-mortem.

## I. Quarterly Synergy Reconciliation

Finance has filed eight GPUs under ergonomic stationery. When a live demo
stops the batch and the GPU rollback fails, what survives a JSON round trip?

[Incident report](./nightmare-i.md) · [Executable source](../examples/nightmare-i.mts)

## II. The Connection Has Tenure

Four workers share a connection that turns poisonous on release. Can the
last worker finish cleaning up before somebody pulls the plug?

[Incident report](./nightmare-ii.md) · [Executable source](../examples/nightmare-ii.mts)

## III. The Backlog That Never Opened

A passenger has checked in the baggage carousel. With four tickets out
and one bag delivered, how far into the backlog did dispatch get?

[Incident report](./nightmare-iii.md) · [Executable source](../examples/nightmare-iii.mts)

## IV. The Reviewer Said Stop

City Hall retracts “Oops.” How much did the model bill for, and what
exactly made it into print?

[Incident report](./nightmare-iv.md) · [Executable source](../examples/nightmare-iv.mts)

## V. The Auditor Only Read the Header

The museum is archiving 10,000 pages of blank paper. How can three
blocks be waiting for tape when the queue only holds two?

[Incident report](./nightmare-v.md) · [Executable source](../examples/nightmare-v.mts)

## VI. The Printer Lost Its Lease

The Ministry of Paperless Government has 36 ways to print nothing. Why
does the technician insist the maintenance tickets are out of order?

[Incident report](./nightmare-vi.md) · [Executable source](../examples/nightmare-vi.mts)

## VII. The Last Ferry to Yesterday

The ferry sold a second New Year's Eve. The bank says two refunds went
through. The purser can produce one receipt. Can the next shift start
again at line one without paying anyone twice?

[Incident report](./nightmare-vii.md) · [Executable source](../examples/nightmare-vii.mts)

## VIII. The Office of Premature Congratulations

The polls have barely closed. Three vans are ready and the recount is in.
Can the duty clerk find the missing twelve telegrams before anyone delivers one?

[Incident report](./nightmare-viii.md) · [Executable source](../examples/nightmare-viii.mts)

## Run them

From the repository root, run `bun install` and `bun run build`. Choose a
case by its Roman numeral. To catch the ferry on either runtime, run

```sh
node examples/nightmare-vii.mts
bun examples/nightmare-vii.mts
```

To replay every incident on Node, run

```sh
for report in examples/nightmare-*.mts; do node "$report" || break; done
```

The examples live in the repository. The npm tarball has suffered enough.

## Write a Nightmare

When adding a case, start with what someone would have to explain the next
morning. Which writes escaped? Who was still holding the connection? How
much of the backlog did we touch? Make those answers assertions. Put real
work in flight before triggering the incident, use explicit handshakes to
replay it, and include a control that would catch a system that simply
stopped doing work. Keep isolated API examples in the reference and unit
tests.
