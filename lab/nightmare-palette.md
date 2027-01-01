[Lab](README.md) · [Nightmares](nightmares.md) · [Source](rendezvous.mts)

# The Map Without Colours

The cartographer lends the printer a map marked `1 2 1`. Only the
cartographer has the palette. The printer lends back a two-byte slot.
It writes the index in the first byte. The cartographer looks up the
colour and writes it in the second.

Who can let go first? On the first lookup the printer still needs
the map, and the cartographer hasn't read the slot yet.

```sh
node lab/rendezvous.mts --palette
node lab/rendezvous.mts --palette --compact
bun lab/rendezvous.mts --palette
bun lab/rendezvous.mts --palette --compact
bun run check
```

## Two receipts before the first colour

Use the [paired driver](coroutines.md#c8--when-does-the-loan-end).
The printer receives the tile and sends the slot back. That send
suspends the printer and gives the cartographer a receipt for the tile.
The cartographer receives the slot and parks for a palette lookup.
That wait gives the printer a receipt for the slot.

**Both sends have finished. Neither loan has finished.** Detach either
buffer on receipt and a later read fails. The two broken programs check
the actual detached views.

```text
tile    lend tile → lend slot → free tile → lookup → settled → filled 1 → take 1 → free slot → lost tile
slot    lend tile → lend slot → free slot → lookup → settled → lost slot
```

The repair adds two explicit messages. The printer waits for `filled`
before taking the colour. It caches the answer, so the third pixel
needs no lookup. After reading the original tile again and checking
the sum, it prints `10 20 10` and sends `printed`. Only then may the
cartographer record acceptance.

## The last reader was in finally

Let the palette lookup throw. The suspended printer records the
unfinished pixel when its generator closes. A `using` block inside
the cartographer unwinds **before** the driver can close the printer.

```text
sender owns tile    settled → free tile → pending undefined → free slot
scope owns tile     settled → pending 1 → free slot → free tile
```

Both exits report `Rejected("offline")`. Checking only the exit loses
the evidence. The test replays the same failure after moving the tile
to `yield* acquire(sheet, ...)` in the scope around both peers. The
printer keeps its own slot in a lexical block.

## Delete the ports

The printer decides which colours to ask for. Give it a callback for
the cartographer's part. Calling the function lends the slot. Settling
the call ends that use. The original tile stays with the scope through
both the call and the printer's finalizer. See the [working recipe](recipes.md#hold-a-loan-through-a-callback).

One subtlety survived the deletion. Queue a power cut during printing.
Delegating the successful proof inside an async generator allows a
microtask before acceptance. Reading the checked value directly keeps
both events in the same turn.

```text
delegate success    print → stop → free tile
read success        print → accepted → stop → free tile
```

Both exits say `Aborted`. The repaired call and the paired driver agree
on the second trace. The fixture checks the entire event log and exit
across 22 schedules, including a missing colour, a bad proof, an
abandoned printer, a rejected lookup, a stop during either lookup,
a stop just after filling the slot and a jam during release.
A jam after success gives `CleanupFailed`. A jam after refusal preserves
the refusal in `Suppressed`.

```text
Exit<MissingColour | BadTile | Abandoned, readonly [number, number[]], Jam>
```

## Constitutional verdict

**Close the coroutine investigation for 0.18.** The reverse transfer
is real. Its lifetime nests inside a call. The extra protocol still
needs the application to name the two decisions and the scope to own
the outer loan. The [measured call](benchmarks.md#the-map-without-colours)
preserves every observed decision and release with fewer moving parts.
[What survives the experiments](coroutines.md#what-goes-into-yeet)
is a rule for choosing the owner and the acknowledgement point.
