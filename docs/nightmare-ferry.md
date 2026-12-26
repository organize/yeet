[← Nightmares](nightmares.md) · [Executable source](../examples/nightmare-ferry.mts) · [How retries release resources](concurrency.md#deadlines-and-retries)

# The Last Ferry to Yesterday

The International Date Line Ferry sells a second New Year's Eve. Have
dinner, count down to midnight, board the ferry and do it all again.
The second glass of champagne is included. The second dinner is a matter
between you and the restaurant.

This year the crossing was cancelled. At the change of shift, the bank
says two people have been refunded. The purser can produce one receipt.
Somebody has put a yellow sticky note on the terminal.

> Start again from the top. Mind the second passenger.

Run one interruption and its restart.

```sh
node examples/nightmare-ferry.mts recall/312/123
```

## Two shifts, one missing receipt

The office owes 64 passengers a refund each. One manifest feeds two
desks in parallel. The archivist copies every line. The refund crew
checks each fare against the register and waits for the archivist's
stamp before asking the bank to pay.

The trouble is the gap between **the bank moving the money** and
**the purser filing the receipt**. Follow the first two passengers
through that gap. The other workers are still busy when dispatch
closes the office.

```mermaid
sequenceDiagram
    participant Desk as Refund desk
    participant Bank as Bank
    participant Journal as Purser's journal

    Note over Desk,Journal: Night shift · First pass through the manifest
    Desk->>Bank: Seat 0 · Refund 1,200 cents
    Bank-->>Desk: Paid
    Desk->>Journal: File receipt for seat 0

    Desk->>Bank: Seat 1 · Refund 1,201 cents
    Bank->>Bank: Credit 1,201 cents
    Bank--xDesk: Cable breaks on the return trip
    Note over Desk,Journal: Dispatch stops the retry · Two payments, one receipt

    Note over Desk,Journal: Morning shift · Read the manifest from the top
    Desk->>Journal: Which receipts are on file?
    Journal-->>Desk: Seat 0 only
    Desk->>Bank: Seat 1 · Same ticket ID, same 1,201 cents
    Bank-->>Desk: AlreadyPaid · 1,201 cents
    Desk->>Journal: Amount matches · File receipt for seat 1
    Note over Desk,Journal: Finish the remaining 62 refunds
```

The morning crew can safely ask twice because the bank accepts only
one payment per ticket ID. That leaves a rather important question.
Can the desk tell the first two ticket IDs apart?

## Two passengers with the same ticket number

The bank has sent over its statement.

| Ticket             |      Credit | Receipt on file |
| ------------------ | ----------: | --------------- |
| `9007199254740992` | 1,200 cents | Yes             |
| `9007199254740993` | 1,201 cents | No              |

Try subtracting those two numbers in JavaScript. You get zero.

The manifest sends the IDs as unquoted JSON numbers. By the time a
reviver sees the numeric value, the last digit of the second ticket is
gone. The [NDJSON reader](./streams.md#reading-exact-json-integers)
also hands us the original token. We keep its digits as the bank key.

```ts
reviver(field, value, context) {
  // context.source: string | undefined
  return field === 'id' ? context.source : value
}
```

This matters even on a perfectly uneventful crossing. Nobody has yet
persuaded two passengers to share a refund.

## The archivist has gone for a stamp

One copy of the manifest arrives. `broadcast` sends the bytes to an
archivist and a refund desk. The archivist feeds every line into SHA-256,
including the opening specimen of invalid JSON and a claim for a negative
fare on a ticket that doesn't exist. The desk quarantines the syntax
error. The ferry's Zod schema has two objections to the second row.
[`parse`](./composition.md#parse-with-an-existing-schema) hands both to
the desk in one `InvalidInput`. A failure of the validator itself would
stop the shift with `Rejected`.

Three workers take claims through `forkEach`. A worker needs two things
before it can pay. It needs the fare from the first register that can
supply it, and confirmation that the archivist has copied this very line.
The fare lookup runs `forkFirst` inside `forkAll`. The quay office is
underwater. The national register answers.

The archivist pauses with line three in hand. We give every runnable
task a turn. Exactly five lines have left the source, including the two
unread lines permitted by `maxLag`. The bank has received **zero calls**.
This is the last moment at which unplugging everything would have been
a satisfactory solution.

## The cable goes out

The bank credits seat 1 and the cable breaks on the way back.
`attempt` maps that particular fault to `ReceiptLost`. The retry policy
allows three attempts. It closes the first connection before opening
the second. The second connection is where the night shift finds us.

| Seat | State when the office stops                                              |
| ---- | ------------------------------------------------------------------------ |
| 0    | The bank paid and the purser filed the receipt. The worker slot is free. |
| 1    | The bank paid. The replacement connection is waiting to ask about it.    |
| 2    | The connection will finish opening only after cancellation.              |
| 3    | The drawer is open. No payment has been sent.                            |

The dispatch task started with `spawn`. Nobody joins it. It watches a fax
and a radio through `select`, assembles fragmented server-sent events and
disregards two impeccably authenticated instructions for last year's
sailing. Only when all four seats have reached the states above can a
current bulletin arrive.

## The order in which things fell apart

In `recall/312/123`, the harbour recalls the refund authorization for `NYE-2`. After seat 0,
the manifest lists seats **3, 1, 2**. The test makes the connections
release in order **1, 2, 3**. Seat 2 opens late and goes straight back
unused. Seat 1's receipt spool jams first. Seat 3's drawer sticks last.

The claims clerk receives this account.

| Field in `Suppressed`       | Finding                       |
| --------------------------- | ----------------------------- |
| `error`                     | `SailingRecalled` for `NYE-2` |
| `suppressed[0].cause.cause` | Cash drawer stuck             |
| `suppressed[1].cause.cause` | Receipt spool jammed          |
| `suppressed[2].cause.cause` | Safe will not lock            |

Worker defects follow manifest order. The safe belongs to the outer
office, which closes after both wires, the manifest, the archive and
every connection. The program sends the outcome through JSON and
`exitSchema`, checks the rehydrated result, then replaces the last repair
description with the number 42. The real report parses as `Right(Left(…))`.
The clerk successfully read an account of a failed shift. The forgery
comes back as `Left(InvalidInput)`, pointing directly to
`error.suppressed[2].cause.cause`.

## Start again from the top

At least 58 lines never left the source. We have no trustworthy offset
for resuming the job. The next shift gets the same manifest, a copy of
the bank's records and the purser's saved receipts. All the scopes,
connections and in-flight requests are gone.

Seat 0 already has a receipt. Seat 1 reaches the bank again with the
original key. The bank returns `AlreadyPaid`. A `recover` handler checks
the amount before filing the missing receipt. **The bank enforces the
one-payment rule.** Yeet controls which failures permit another attempt
and when that attempt can start.

A separate replay gives the bank a credit of one cent for seat 1.
The desk returns `DisputedFare` and leaves both sets of books untouched.
The remaining 1,200 cents have been referred to a human.

## Run the whole night

```sh
node examples/nightmare-ferry.mts
bun examples/nightmare-ferry.mts
```

Each of the six manifest orders runs against all six release orders
and three ways to close the office. Use `recall` for the harbour order,
`disconnect` for parent cancellation or `silence` for an unanswered
confirmation request. The last case expires a real deadline against a
peer that can wake only on cancellation.

Each of the **108 incidents** gets a restart. The control completes the
same work in one shift, including the lost acknowledgement. We compare
every transfer against its statement and check the statement against
the fare list. A map alone could hide a second payment under the same key.

Sixty-four passengers. 78,816 cents. One New Year's Eve apiece.

[Previous · The election](nightmare-election.md) · [All Nightmares](nightmares.md)
