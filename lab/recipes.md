[Lab](README.md) · [Decision](coroutines.md#what-goes-into-yeet)

# Receipts and loans

## Does a checked receipt need an operation?

For a fixed exchange, [inspect the synchronous outcome](#keep-a-synchronous-decision-and-its-receipt-together)
and check the current owner before acknowledging success. A cancellation
queued during inspection can run between a successful `yield*` and the
next line of an async generator. Moving the acknowledgement across
that boundary changes which work happens.

The [0.18 review](coroutines.md#c11--what-earns-a-public-contract) keeps
the typed rendezvous local. Its additional guarantee is checking two
independently written peers. The archive can express its fixed order
using ordinary calls, with the same failures and ownership choices.

[The railway and harbour](nightmare-connection.md) have no fixed
message order. They can keep separate generators and synchronous
inboxes. A neutral loop checks the owner before and after each pull.
The application still decides which operator speaks first and when
silence means the work is finished.

The [map printer](nightmare-palette.md) must make a reverse transfer
before it accepts the tile. The slot fits inside a callback. The tile
belongs to the scope around both readers. [The 0.18 decision](coroutines.md#what-goes-into-yeet)
keeps the existing operations and closes the coroutine investigation.

## Keep a synchronous decision and its receipt together

An async generator can suspend at `yield*` even when the delegated
generator finishes synchronously. If a receiver must acknowledge a
successful inspection in the same turn, inspect the `Either` locally.
Delegate a refusal and check the current owner's signal immediately
before the write.

```ts
import { scoped, type Either } from '@big-time/yeet'

function printAccepted(
  parent: AbortSignal,
  inspect: () => Either<'WrongFrame', number>,
  print: (frame: number) => undefined,
) {
  return scoped(parent, async function* (s) {
    s.throwIfAborted()
    const result = inspect()
    if (result._tag === 'Left') return yield* result
    s.throwIfAborted()
    print(result.value)
    return result.value
  })
}
// printAccepted(...) → DelegablePromise<Exit<'WrongFrame', number>>
```

If inspection stops the owner synchronously, printing is skipped. If it
queues cancellation in a microtask, printing can finish before that
microtask runs. The final exit can still be `Aborted`. An exit alone
cannot tell you whether the write happened.

Inside a fork, use the child's signal. After joining a child, check
the waiting parent's signal before starting a new side effect. For
asynchronous approval, wait for the actual decision first. See the
[proof and seal comparison](coroutines.md#c11--what-earns-a-public-contract).

## Hold a loan through a callback

A printer borrows an indexed tile. It lends a two-byte slot back to
the cartographer, who reads the index and writes the colour. Either
side can be the last reader. Give the tile to the enclosing scope and
keep the slot in the loop that uses it.

```ts
import { acquire, scoped, type Either } from '@big-time/yeet'

function colourTile(
  parent: AbortSignal,
  open: () => Uint8Array<ArrayBuffer>,
  fill: (
    slot: Uint8Array,
    signal: AbortSignal,
  ) => Promise<Either<'Missing', void>>,
) {
  return scoped(parent, async function* (s) {
    const tile = yield* acquire(open, (view) => {
      view.buffer.transfer()
    })
    const pixels: number[] = []
    const slot = new Uint8Array(2)
    try {
      for (const id of tile) {
        slot[0] = id
        yield* await fill(slot, s)
        s.throwIfAborted()
        pixels.push(slot[1]!)
      }
      return pixels
    } finally {
      slot.buffer.transfer()
    }
  })
}
// colourTile(...) → DelegablePromise<Exit<'Missing', number[]>>
```

Here `open` supplies an exclusively owned buffer. The callback must
finish using the slot before it settles, including on cancellation.
On success it must have written the second byte. TypeScript checks
the refusal and result types. Those lifetime and write obligations
remain part of the callback contract.

The [map incident](nightmare-palette.md) also checks a printer that
needs the tile during failure cleanup. A sender's own `finally` can
run before the receiver's last read.
