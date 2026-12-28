[← Nightmares](nightmares.md) · [Executable source](../examples/nightmare-hotel.mts) · [Compare schedules](testing.md#compare-two-programs-on-the-same-schedule)

# The Hotel That Checked Out Tomorrow

At midnight the Grand Yesterday replaces its leather ledger with a
terminal. The porter copies the occupied rooms, rings the bell and puts
the book away. The clerks keep talking to their guests.

At 00:01, Ada and Bea have the same room. On another night Ada has
the room to herself, but her bank says she brought a friend.

```sh
node examples/nightmare-hotel.mts
```

Read the `failing` and `passing` rows of each [counterexample](testing.md#read-a-counterexample).
The first item on each row tells you what happened next. In both
incidents, moving the bell just one place lets the hotel get away with
a broken migration.

## One room, two clocks

Each clerk can offer, book and reply, in that order. The bell can ring
between any two of those actions. The bank takes payment when a booking
succeeds. The reply might never reach the desk.

```mermaid
flowchart TD
    A[Ada's clerk] --> O[Offer room 13]
    B[Bea's clerk] --> O
    O --> C{Claim in the active book}
    M[Midnight bell] --> T[Copy the ledger and switch to the terminal]
    T -. changes the active book .-> C
    C -->|Taken| F[Reply Full]
    C -->|Available| D[Debit the guest]
    D --> R{Reply received?}
    R -->|No| K[Retry with the same payment key]
    K --> P[Print the room key]
    R -->|Yes| P
    P --> J[Join both clerks and the clock]
    F --> J
    J --> S[Stop the monitor and close the printer]
    S -->|Jam| L[Report CleanupFailed]
    S -->|Clean| H[Return the desk receipts]
```

The original hotel stays on paper. Its bell still rings, which gives
[`compareSchedules`](testing.md#compare-two-programs-on-the-same-schedule)
the same decision to replay against the new hotel. Both guests get a
reply slot, even when the answer is “Full”. The bank and printer faults
are chosen once per night. A second booking can therefore show up in the
books without changing the questions the scheduler has to ask.

## Who owns an offer?

| Decision  | A clerk remembers the old book       | A clerk checks the current book    |
| --------- | ------------------------------------ | ---------------------------------- |
| Offer Ada | Quote from the ledger                | Quote from the ledger              |
| Midnight  | Copy an empty page                   | Copy an empty page                 |
| Book Ada  | Write in the retired ledger          | Write in the terminal              |
| Book Bea  | The terminal is empty. Welcome, Bea. | The terminal says Ada. Sorry, Bea. |

The first difference is `Changed:bookings` at index 1. Move Ada’s booking
ahead of midnight and the porter copies her name. That explains why the
dry run went so well.

The repair checks availability and claims the room together, in the
active book. Here those two operations run without an `await`. A real
hotel with several processes would need its reservation store to enforce
that guarantee.

## How many times did Ada pay?

This time Ada books **before** the bell. The porter copies her name.
The bank takes the money and loses the acknowledgement. After the bell,
[`retry`](concurrency.md) gives the clerk one more attempt.

| Payment key         | Before midnight | After midnight    | Debits |
| ------------------- | --------------- | ----------------- | -----: |
| Includes the system | `ledger/13/Ada` | `terminal/13/Ada` |      2 |
| Identifies the stay | `13/Ada`        | `13/Ada`          |      1 |

The first difference is now `Changed:charges` at index 1. Deliver the
missing-reply notice before midnight and even the faulty clerk reuses the
first key. Both versions print exactly one room key either way.

Room and guest identify a stay in this one-night model. In a real
booking system use a durable payment ID. Ada may come back.

## Please leave your key at reception

Each payment attempt closes its own bank session. Reception owns the
[printer and its monitor](architecture.md#who-keeps-the-night-watch)
across both shifts. The monitor stops after the clerks finish. Then the
printer can jam while closing, with the key already in Ada’s hand.
`CleanupFailed` tells reception to service the printer. Repeating the
booking would be a particularly expensive way to clear a paper jam.

The program first checks the paper hotel against an independent rule.
The first clerk through the booking gate must have the only booking,
the active room entry, one debit and one key. It checks the receipts
and the exact release order too. Then it replays the paper hotel against
the repaired terminal and compares every observation.

There are 20 ways to interleave two ordered sets of three actions and
seven places to ring the bell. Multiply by two bank answers and two
printer conditions. **560 nights** go by before breakfast.
