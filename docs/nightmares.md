[← README](../README.md) · [Documentation](./README.md)

# Nightmares

A Nightmare is an executable incident report. Give several parts of yeet
a job to do together, then arrange for something to go wrong at the least
convenient moment. A little institutional absurdity helps.

When adding a case, start with what someone would have to explain the next
morning. Which writes escaped? Who was still holding the connection? How
much of the backlog did we touch? Make those answers assertions. Put real
work in flight before triggering the incident, use explicit handshakes to
replay it, and include a control that would catch a system that simply
stopped doing work. Keep isolated API examples in the reference and unit
tests.

| Case                                                                       | System under stress                                                                                                           | What must remain true                                                                                                                         |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| [I: Quarterly Synergy Reconciliation](./nightmare-i.md)                    | A malformed NDJSON expense feed fans into bounded AI and policy work while transactions, SSE streams, and cancellation unwind | One primary domain failure survives; cleanup defects remain attached; unread transport data stays unread; the final outcome survives the wire |
| [II: The Connection Has Tenure](./nightmare-ii.md)                         | Four bounded workers share an outer connection while the scope closes and cancellation races resource acquisition             | Every child finishes teardown before the connection is released; resources opened after cancellation are released and never exposed           |
| [III. The Backlog That Never Opened](#iii-the-backlog-that-never-opened)   | Four baggage handlers race flight lookups and hold tickets on a shared belt                                                   | Stopping the belt returns every ticket and leaves the fresh cursor unopened                                                                   |
| [IV. The Reviewer Said Stop](#iv-the-reviewer-said-stop)                   | A model, an editor and a blocked news ticker share a live edition                                                             | Publish one word, check the edition and retain both failures during recall                                                                    |
| [V. The Auditor Only Read the Header](#v-the-auditor-only-read-the-header) | A header inspector, a SHA-256 digest and a stalled tape drive share one upload                                                | Bound unread blocks, verify the archive and discard partial writes                                                                            |
| [VI. The Printer Lost Its Lease](#vi-the-printer-lost-its-lease)           | An unjoined lease renewer interrupts three workers in 36 schedules                                                            | Keep the primary cause, order the maintenance tickets and leave 9,997 orders unread                                                           |

## III. The Backlog That Never Opened

Someone has checked in the baggage carousel. The dispatcher has a budget
of 100 bags and two lazy cursors. `Iterator.concat(...).take(100)` gives
retries first claim. Each of four `forkEach` workers runs `forkFirst` against
two routing services and acquires its own ticket on a shared belt.

The first bag waits for three other tickets before arriving. Stopping there
must return the other three tickets before releasing the belt. In a second
run, returning ticket three jams the machine. The early break must surface
the jam. In both incidents the fresh cursor stays closed. A full shift
delivers three retries and 97 fresh bags exactly once.
[Run the dispatcher](../examples/nightmare-iii.mts).

## IV. The Reviewer Said Stop

City Hall has authorized one word of a 10,000-token retraction. The editor
replies after “Oops.” While `select` arbitrates between the model, editor
and ticker, the press must honor the stop even if another token is already
in flight. The editor's command arrives as a fragmented server-sent event.

A stale edition gets rejected. A blackout publishes nothing and cancels
the waiting editor. During a recall, the pending ticker read fails and the
edition lock jams. Both defects must travel with the recall, in that order.
All three desks close before the lock is released.
[Run the newsroom](../examples/nightmare-iv.mts).

## V. The Auditor Only Read the Header

The museum is archiving 10,000 pages of blank paper. A header inspector
retires after one block. The archivist hashes every byte. Until the tape
drive starts reading, `broadcast` can pull only two blocks. During writing,
one more may be in flight. A successful archive must match the independent
digest of the staged bytes.

A GIF disguised as a PDF causes a rewind failure and a broken cabinet key.
A different upload runs out of tape on block 257 while the archivist waits
for a receipt. Neither incident may seal a partial archive.
[Run the archive](../examples/nightmare-v.mts).

## VI. The Printer Lost Its Lease

The Ministry of Paperless Government needs 10,000 copies of “How to cancel
a print job.” The fax sends a malformed row, then splits an official seal
inside a UTF-8 character. After recovering the first row, three workers
block on ink, a tray acquisition and a nested encoder. Only then can the
unjoined renewer lose the lease, reject, or trigger a fire drill.

The program crosses three primary failures with all six manifest orders and
both orders of worker cleanup failure. The late tray must be released unused.
The ink drain and encoder defects must follow manifest order even when they
occur in reverse. Printer rollback fails last. Each incident prints nothing
and leaves 9,997 orders unread. The control prints all 60 pages.
[Run the print shop](../examples/nightmare-vi.mts).

## Run Them

```sh
node examples/nightmare-i.mts
node examples/nightmare-ii.mts
node examples/nightmare-iii.mts
node examples/nightmare-iv.mts
node examples/nightmare-v.mts
node examples/nightmare-vi.mts

bun examples/nightmare-i.mts
bun examples/nightmare-ii.mts
bun examples/nightmare-iii.mts
bun examples/nightmare-iv.mts
bun examples/nightmare-v.mts
bun examples/nightmare-vi.mts
```

All six examples are type-checked with the repository and are intentionally absent
from the published package. The npm tarball has suffered enough.

---

[← Documentation](./README.md)
