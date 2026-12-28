[← Nightmares](nightmares.md) · [Executable source](../examples/nightmare-museum.mts) · [Scheduling and replay](testing.md#find-and-replay-a-race)

# The Museum of Unique Objects

Two visitors arrive at the cloakroom with ticket number one. One wants
her umbrella. The other insists he checked a grand piano.

Both sales succeeded. The museum has the receipts.

```sh
node examples/nightmare-museum.mts trace
```

## Count the rolls

Each entrance opens a desk. Each desk asks for a roll of numbered tickets.
With an ordinary resource description the museum loads two rolls, both
starting at one. With [one shared description](concurrency.md#share-dependencies-across-parallel-acquisitions)
the desks wait for the same roll and unload it once.

The first schedule prints tickets one and two. Change the timing and the
second visitor still has a piano claim.

## Count the reservations

The printer takes time. In the failing version a desk reads the next number,
waits for the printer and then advances the counter. The scheduler finds
this sequence on a single shared roll.

| Decision     | East     | West     | Next number |
| ------------ | -------- | -------- | ----------: |
| Reserve east | Reads 1  |          |           1 |
| Reserve west |          | Reads 1  |           1 |
| Print east   | Prints 1 |          |           2 |
| Print west   |          | Prints 1 |           3 |

Even the closing count looks right. Two tickets used, next number three.
The invariant has to inspect **the tickets that actually printed**.

Before changing the code, ask for a passing run with `maxContrasts: 8`.
Read the [failure summary](testing.md#read-a-counterexample) at the point
where the two schedules part. Both desks are open
and East has read ticket one. Which gate opens next?

| Next gate        | Printed tickets |
| ---------------- | --------------- |
| `reserve west#1` | 1, 1            |
| `print east#1`   | 1, 2            |

The printer decides when a number becomes unavailable. That belongs to
the desk issuing the ticket.

## Move one line

```diff
 const ticket = next
+next++
 await gate(`print ${desk}`)
-next++
 return ticket
```

Now the read and increment happen in one synchronous turn. The program
replays the exact failing decisions against both versions. East and West
print **1, 1** before the change and **1, 2** afterwards.

Here is the repaired sale with the clock left out. A desk returns a function
that reserves a number when called. Both functions borrow the same roll
until the two print jobs finish.

```ts
import { resource, scoped } from '@big-time/yeet'

const roll = resource(loadRoll, { release: unload }).shared()

function desk(name: string) {
  return resource(function* () {
    const paper = yield* roll
    return () => printTicket(name, paper.next++)
  })
}

const entrances = resource({ east: desk('east'), west: desk('west') })

const sales = await scoped(async function* (s) {
  const printers = yield* entrances
  return yield* s.forkAll(printers)
})
// Inferred success: { east: number; west: number }
```

Two desk opening orders times six ways to interleave two reservations
and their prints give **12 schedules**. The check allows the second
ticket to print first. It requires both printed numbers and both receipts
to contain exactly one of each number. This covers one in-memory counter
and the explicit suspension points in the example.

The program also [runs both versions on every order](testing.md#compare-two-programs-on-the-same-schedule).
The desks open and close in the same order in each pair. Four orders
finish one sale before the other desk reserves a number. The receipts
agree. In the other eight orders, both desks reserve before either
prints. The repair changes one visitor’s ticket.

## Keep the receipts

The last run jams the roll during unloading. The caller gets
`Left(CleanupFailed)` with a `PaperJam` incident after both tickets have printed. Retrying the whole scope
would load a fresh roll starting at one. Send someone to fix the printer.

[Next · The election](nightmare-election.md)
