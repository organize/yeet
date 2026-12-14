[← Nightmares](./nightmares.md) · [How bounded workers pull items](concurrency.md#bounded-workers)

# Nightmare III: The Backlog That Never Opened

A passenger has checked in the baggage carousel. The first bag to come
round is therefore the last one anyone is prepared to handle.

By the time the supervisor stops the belt, four handlers have signed out
tickets. Arrivals would like to know whether anyone has opened the fresh
luggage queue. Lost Property would like its tickets back. Both departments
have been sent a spreadsheet containing a single row.

[Read the executable source.](../examples/nightmare-iii.mts)

## The Missing Column

`completed` tells us which bags arrived. It tells us very little about
which bags we disturbed. A dispatcher could read all 1,200 records, deliver
one bag, and produce exactly the same spreadsheet.

So the two input cursors keep their own books. Each records its name when
someone first asks for a bag, counts every pull, and signs out in `finally`.
The shift budget applies to the combined queue.

```ts
const jobs = Iterator.concat(cursor('retry', 200), cursor('fresh', 1000)).take(
  100,
)
// jobs: IteratorObject<string, undefined, unknown>
```

There are enough retries to occupy the entire shift. Even opening the
fresh cursor to see whether anybody is waiting would leave a mark.

## Four Tickets Out

Each `forkEach` worker asks two routing services where its bag belongs.
The flight database returns `FlightNotFound`. Lost Property accepts
everything. `forkFirst` lets that second answer stand, and the worker
acquires a ticket on the shared belt.

The handler with `retry/1` waits until all four tickets are out. The
other three wait for cancellation. That arrangement gives the supervisor
a real mess to interrupt on every run, even on a very fast machine.

When the first completion arrives, the supervisor breaks out of the loop.
A worker slot has just become available, so the dispatcher may already
have asked for a fifth bag. The test allows that one refill.

## Shift Reconciliation

| Entry                            | Stop after one bag | Same stop, jammed belt | Full shift   |
| -------------------------------- | ------------------ | ---------------------- | ------------ |
| Bags delivered                   | 1                  | 1                      | 100          |
| Records pulled                   | 4 or 5             | 4 or 5                 | 100          |
| Fresh cursor opened              | No                 | No                     | Yes          |
| Tickets returned on cancellation | 2, 3, 4            | 2, 3, 4                | None         |
| Result                           | `Right(1)`         | `Left(Rejected)`       | `Right(100)` |

In the middle run, handler three returns the ticket and the belt eats
its label. The release callback throws. A perfectly ordinary `break` was
in progress, so the jam is the first failure and gets the headline.
The other handlers still have to finish. The belt can close only when its
ticket register is empty, and a handler touching it afterwards trips a
separate alarm.

For the full shift, dispatch puts just three bags in the retry queue.
The final tally lists all three and 97 distinct fresh bags. Both
cursors close. We now have evidence that somebody knows how to open the
second queue.

## Run it

```sh
node examples/nightmare-iii.mts
bun examples/nightmare-iii.mts
```

---

[← Nightmares](./nightmares.md)
