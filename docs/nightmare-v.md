[← Nightmares](./nightmares.md) · [How broadcast limits lag](concurrency.md#broadcast-one-source-to-named-consumers)

# Nightmare V: The Auditor Only Read the Header

The museum has finished digitizing 10,000 pages of blank paper. To help
future scholars spot a missing page, the museum has numbered them.

The auditor examines the first block, writes “PDF” in the catalogue and
goes to lunch. The archivist is still at work. The tape drive is rewinding.

[Read the executable source.](../examples/nightmare-v.mts)

## A Queue of Two

`signal.broadcast` gives three readers a share of the same scan. The
auditor checks for `%PDF-` and returns immediately. That ends one
subscription. The archivist still needs every block for a SHA-256 digest,
and the tape drive needs every block in order.

The test holds the drive behind a promise and lets the event loop reach
`setImmediate`. Everyone who can get ahead has had the chance. Here is
the inventory before we let the drive make its first read.

| Station           | Blocks |
| ----------------- | -----: |
| Scanner pulled    |      2 |
| Auditor inspected |      1 |
| Archivist hashed  |      2 |
| Tape drive staged |      0 |

With `maxLag: 2`, the drive has two unread blocks. The scanner has to
wait. Once the drive takes a block, a slot opens immediately. The drive
can still be busy writing that block when the scanner fills the slot.

This is how a queue of two can leave **three blocks unwritten**. The
test counts the difference between pulls and writes at every pull. A
fourth outstanding block would require an explanation from Collections.

## Please Retain Your Receipt

At block 257 the archivist updates the hash, then waits for a receipt
from the drive before continuing. On a good day, writing block 257
produces the receipt. Today the reel holds 256 blocks.

`attempt` turns the failed write into `OutOfTape` with `page: 257`.
The archivist has a second way out of the wait. Cancellation resolves
the same promise, letting the digest reader close even though the receipt
will never arrive. The scanner stops somewhere between blocks 257 and 259. The tape release callback discards all 256 staged blocks.

## A Portrait of the Curator

The other failed submission begins with `GIF89a`. This one the auditor
can handle personally. The catalogue entry survives two further mishaps.

| Field in `Suppressed` | Finding                                   |
| --------------------- | ----------------------------------------- |
| `error`               | `UnsupportedFormat` with magic `GIF89a`   |
| `suppressed[0]`       | `Rejected` — Tape drive refuses to rewind |
| `suppressed[1]`       | `Rejected` — Cabinet key snapped          |

At most two blocks leave the scanner. The animated GIF of the curator
remains in private hands.

## Accession Approved

On the successful run, the program hashes the concatenated tape contents
independently and compares the result with the archivist's digest before
authorizing the seal. The scanner shuts off before the tape is sealed.
The caller gets `Right('PDF')`.

The auditor's jurisdiction extends exactly five bytes into the file.
The specimen starts with `%PDF-1.7` and continues with `blank 2` through
`blank 10000`, one line apiece. The test checks every number. Even two
perfectly blank pages can be shelved in the wrong order.

## Run it

```sh
node examples/nightmare-v.mts
bun examples/nightmare-v.mts
```

---

[← Nightmares](./nightmares.md)
