[← Nightmares](nightmares.md) · [Executable source](../examples/nightmare-manifest.mts) · [Compare schedules](testing.md#compare-two-programs-on-the-same-schedule)

# The Last Ferry Takes No Refunds

The passenger in Cabin 9 has paid 700 cents. The captain has a pen, the
passenger has second thoughts and the bank has a very small window in
which to get a receipt across the harbour.

The purser proposes a shortcut. “We can skip the refund if we never
got a receipt.” Run the sailing twice. Look for the second entry in
the bank book.

```sh
node examples/nightmare-manifest.mts
```

## Who owns the fare?

The bank records the debit before the race begins. Boarding requires a
receipt, an open manifest and a passenger who still wants to go. Once a
name is in the book, a later cancellation cannot pull it off the boat.

```mermaid
flowchart TD
    D[Debit 700 cents] --> R[Wait for receipt]
    R --> B{Can we board?}
    C[Passenger cancels] -.-> B
    M[Captain closes manifest] -.-> B
    B -->|Yes| A[Write Cabin 9 into the manifest]
    B -->|No| L[Purser checks the debit]
    L --> F[Issue or verify the credit]
    F --> P{Printer closes cleanly?}
    P -->|No| J[Report cleanup failure and stop]
    P -->|Yes, reply missing| F
    P -->|Yes, reply received| S[File the receipt]
```

The passenger owns the boarding scope. The purser owns the refund.
Sharing the passenger’s cancellation signal with the purser would let
a departing customer cancel their own refund.

## The missing line

`compareSchedules` gives the two pursers the same decisions. The first
difference is `Changed:writes` at index 1. Both agree that the passenger
stayed ashore. The bank lost the debit reply.

| Purser             | Bank writes in cents | What the passenger paid |
| ------------------ | -------------------- | ----------------------- |
| Checks the ledger  | `[700, -700]`        | Nothing                 |
| Checks the receipt | `[700]`              | A full fare             |

The program replays that failure. Then it replaces the shortcut with
`refund`. If the **credit** reply goes missing too, the second attempt
finds `AlreadyPaid`. The [recovery handler](optimizer.md#recovering-a-payment)
checks the amount before accepting it. There is only one passenger in
this model, so the second entry is always their credit.

## The printer has the last word

Each attempt borrows a printer. A jam during release leaves the bank
write intact. After a successful credit the jam gives `CleanupFailed`.
After a lost credit reply it gives `Suppressed` with `LostReply` as the
primary failure. In both cases the purser stops. Only a lost reply with
a clean release earns another attempt.

The reply comes before boarding. Cancellation and the captain’s pen can
fall anywhere, giving 12 orders of four events. Lose either bank reply
independently and let the printer jam or behave. That makes **96 sailings**.
The audit derives the expected passenger list from the order of events,
checks every write and printer release, then compares the repaired purser
with the ledger model on all 96.

The [optimizer test](../src/unplugin/manifest.test.ts) runs both versions
of this program on Node and Bun. It also compares the interpreted and
optimized purser directly on every schedule. A compiler that returned
the same ticket but closed the printer twice would fail the audit.
