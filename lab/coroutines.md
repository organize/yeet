[0.18 lab notes](README.md#the-ministry-of-interrupted-conversations) · [Transfer](transfer.mts) · [Rendezvous](rendezvous.mts)

# The Ministry of Interrupted Conversations

## What goes into Yeet?

**Close C0–C13 here. Keep the existing scope and delegation model.**
We wanted to know whether two independently written, resumable programs
need a new Yeet operation to exchange work safely.

| Decision for 0.18                                                                                                                                                           | Evidence                                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keep the [pull-only type check](../docs/streams.md#when-the-producer-expects-a-reply).                                                                                      | A reader that always calls `next()` cannot supply a required reply. TypeScript can reject that mismatch at the call.                                                                  |
| Keep the [fork allocation changes](benchmarks.md#keeping-the-same-turns).                                                                                                   | The observed suspension, winners and cleanup order survived 9,504 comparisons per engine. Lower allocation did not consistently improve throughput.                                   |
| Teach [where to acknowledge](recipes.md#keep-a-synchronous-decision-and-its-receipt-together) and [who holds a borrowed buffer](recipes.md#hold-a-loan-through-a-callback). | A queued stop can split a decision from its receipt. A sender can unwind before the receiver's final read. Both recipes run against the package.                                      |
| Leave the driver, ports and tickets in the examples.                                                                                                                        | The archive reduces to calls, the railway needs a neutral loop, and the map needs a callback inside a scope. The three applications have different rules for progress and acceptance. |

The first two changes came from the earlier passport and fork work.
The coroutine series adds executable examples, regression checks and
guidance. It adds no runtime operation or public type.

**The boundary we reached.** Native generators can exchange 100,000
messages in one turn with zero observed Node promise initializations.
A typed pair can reject crossed ports and a fresh ticket can reject a
replayed receipt. A matching pair can still both send first, both
finish too early or release a buffer while a reader needs it. The
driver can see a suspension. Only the application knows what that
suspension means.

## Run the experiments

The printer wants one byte. It reads **N** and asks for two more. The
scanner hands over **OW**. The printer asks for four and gets **!**.
A short page ends the conversation. The scanner wants a receipt.

Who owns the page while the printer is reading? When can the scanner
safely take it back? Try both experiments from the repository root.

```sh
node lab/transfer.mts
node lab/rendezvous.mts
bun lab/transfer.mts
bun lab/rendezvous.mts
bun run check
```

These are local experiments for 0.18. The commands above use native
JavaScript. The optional `--compare` run also loads Yeet for C4.
Add `--compact` to run the same checks with C5's one-shot iterators.
Use `--nightmare` for C6, `--shapes` through C7 or `--operations` through C8.
Use `--lifetime` for C9, `--nested` for C10 or `--contract` for C10 and C11.
Use `--dispatch` for C12 or `--palette` for C13. The runtime commands check behavior. The type check also verifies the
inferred protocols and the calls TypeScript must reject.

## C0 — Let the sender choose the next desk

An ordinary loop can route a number through dispatch, post and rail.
The [relay](transfer.mts) gives every desk its own
generator, local variables and a key held with `using`. Each desk chooses
the next one based on the message it received.

```ts
function* relayDesk(name: string): Desk {
  let n = yield ready // n: number
  while (n > 0) {
    n = yield [destination(name, n), n - 1]
  }
  return name
}
```

Two native details matter. The first `next(value)` ignores its argument,
so the driver advances every desk to `ready` before sending any messages.
And a running generator cannot be entered again. If A calls B's `next`
and B immediately calls A's, JavaScript throws a `TypeError`.

Instead each desk yields its destination and message. A loop calls the
chosen generator's `next(message)` after the previous call has returned.
That loop is a **trampoline**. Control can move in either direction and
even back to the same desk. The underlying generators still return to
one driver. Only explicitly delegated generator frames can suspend.

The first desk to finish ends this relay. Its key is released first.
A `DisposableStack` closes the other desks in reverse registration order.
If a finalizer yields a transfer, the driver repeats `return()` to reach
the outer cleanup. Calling `next()` there would accept another message.

## C1 — Give both peers a say

The [typed exchange](rendezvous.mts) has two peers and no
mailbox. A send waits for the matching receive. The printer and scanner
each describe their half by delegating ordinary generator helpers.

| Port    | Printer | Scanner | Payload            |
| ------- | ------- | ------- | ------------------ |
| Demand  | Send    | Receive | `number`           |
| Page    | Receive | Send    | `Uint8Array`       |
| Receipt | Send    | Receive | `{ read: number }` |

```ts
function* read(size: number) {
  yield* demand.send(size)
  return yield* page.receive()
}

const log: string[] = []
const result = exchange(scan('NOW!', log), print(log))
// result: readonly [{ read: number }, string]
```

The example checks the full type of `read`. The two yielded operations
survive extraction, and `yield* read(size)` returns a `Uint8Array`.
The driver's return tuple keeps each peer's own result type.

### What the compiler can check

The C1 ports each have a unique symbol and a payload type. A declaration-only
function property takes both as arguments and returns the payload. The
identity also appears as a readable field. Strict function checking
therefore keeps both types invariant. Even `port<1>` and `port<number>`
with the same symbol cannot be interchanged.

TypeScript infers a union of operations from each peer. `Dual` flips
send and receive on every member of one union. The result must match
the other union in both directions. `NoInfer` keeps the compatibility
test from influencing the inferred peer types. A strict function
property also checks the input of `next`, as in the
[sequence reader check](../docs/streams.md#when-the-producer-expects-a-reply).

This catches omitted ports, extra ports, incompatible payloads and
two senders for the same operation. It loses order and repetition.
A printer that waits for a page before requesting it still type-checks.
Both peers are waiting to receive, so the driver reports
`No matching peer` on the first turn. Asking twice when the other side
answers once produces `Peer left early`.

### What a handoff proves

Each port factory evaluates a fresh class containing `#value`. Even two
calls with exactly the same symbol and type create different private
names. The receiver checks `#value in packet` before reading the payload.
No assertion converts an unknown value to the requested type.

1. The driver checks opposite directions and equal port IDs.
2. It resumes the receiver with the offer. The receiver claims it once
   and leaves its own ticket in the offer.
3. When the receiver next suspends or returns, the driver resumes the
   sender with that ticket. The sender checks identity before continuing.
4. The sender's `using` block releases the page by transferring its buffer.

For the first page the log reads `request 1 → read 1 → free`. If the
receiver throws, the driver closes the sender without acknowledging the
offer. A throwing disposer and the original failure both survive in a
native `SuppressedError`.

The loan lasts **one receiver turn**. Returning the view from the receiver
is legal TypeScript. The test shows it already has zero bytes by the time
the caller sees it. A reader that needs the data later must copy it or
arrange an explicit transfer of ownership.

## Synchronous stress checks

| Experiment  | Work completed before the queued microtask | Node promise initializations |
| ----------- | -----------------------------------------: | ---------------------------: |
| Three desks |                        1,000,000 transfers |                            0 |
| Two peers   |       50,000 round trips, 100,000 handoffs |                            0 |

Both Node and Bun check that a queued microtask stays pending until the
exchange returns. Node additionally counts `PROMISE` initializations with
`async_hooks` during the run. Iterator results, offers and tickets still
allocate. A long synchronous exchange can also keep other work waiting.

## C2 — Wait only on a miss

In the [hybrid exchange](rendezvous.mts), the scanner can
satisfy a request from memory or ask for an asynchronous read. The
printer keeps its synchronous generator. It has no new messages to handle.

```ts
function* fileServer() {
  const size = yield* demand.receive() // size: number
  const file = yield* new Pause(() => readFile(new URL(import.meta.url)))
  return yield* receipt.send({ read: file.subarray(0, size).length })
}
```

The example reads its own source file. A cache hit skips `Pause`
entirely. An explicit wait always crosses an `await`, even when its
promise has already fulfilled. The driver never tries to inspect the
internal state of a promise.

### One owner through the switch

1. `hybrid` opens a `DisposableStack` and drives both generators directly.
   If they finish now it returns their tuple on the same stack.
2. On the first wait, `owner.move()` transfers both close callbacks to a
   single async function. The original block can exit safely. The new
   owner stays live through every later suspension.
3. When the promise settles, the continuation calls `advance()` directly.
   It consumes the answer and runs all available handoffs up to the next
   wait or completion. Even a long exchange needs only one async frame.

A pause implements `Symbol.iterator` and `next` itself. On the first pull
it is also the iterator result, with `done` false and `value` pointing to
itself. On the next pull the successful completion record already has
the shape `{ done: true, value }` that `yield*` needs. This saves a separate
generator per wait. A rejected operation throws at the requesting
`yield*`, where the peer can recover. An unhandled rejection closes both
peers. The test checks that a throwing release preserves both causes.

The compiler removes private pauses before comparing the two protocols.
A peer that waits still owes every receipt. If neither peer can pause,
the inferred result stays `readonly [A, B]`. A possible pause widens that
to the tuple or a promise of the tuple. The actual return is synchronous
even for that wider type when every request hits the cache.

### Where a turn ends

Two externally controlled promises split six round trips into three
bursts. The test observes the first burst before `hybrid` returns. It
resolves each gate and checks the next burst after just one microtask,
including the final release. A separate test hands out a page, copies
its bytes and waits. The original view is detached **before the waiting
operation starts**. A wait ends the receiver's turn just like any other
suspension.

The [cost measurements](benchmarks.md#coroutine-handoffs) use already
fulfilled promises to isolate the driver from I/O latency. The two
pending gates and the file read run outside the timed batches.

This driver starts one wait at a time, left first if both peers pause.
It assumes each wait can finish independently. A peer waiting for work
that only its parked partner can start can stall the entire exchange.
Long synchronous bursts can starve other work.

## C3 — Both lines are waiting

The [switchboard control](rendezvous.mts) parks two real C2
peers. A connection needs both lines. The first lazy wait starts and
the second never runs. Starting the two lifts together solves this
specific dependency. Both peers share one connection in that control.

[The Ministry of Interrupted Conversations](nightmare-ministry.md) gives
each subscriber an independent operation and release. It compares a
native join with `scoped`, `forkAll` and `acquire` across 40 schedules,
then checks what happens when neither subscriber will speak first.
The general C2 driver still starts waits serially. The experiment
places the concurrent join at the point where the application knows
both operations can start together.

## C4 — Does Yeet need a coroutine operation?

**Keep the rendezvous local.** A printer that always receives the same
kind of receipt can express its entire side of the exchange with one
ordinary generator.

```ts
function* requests(count: number): Generator<number, number, { read: number }> {
  let n = 0
  for (let i = 0; i < count; i++) {
    const receipt = yield n // receipt: { read: number }
    n = receipt.read
  }
  return n
}
```

The scanner pulls a demand and calls `next({ read })` with its answer.
On a cache miss the scanner awaits the read and resumes the same loop.
The [measurements](benchmarks.md#coroutine-alternatives) give this loop,
the callback and the two C2 peers the same suspension counts. The
ordinary iterator uses about a tenth of the C2 allocation on ready work.

The more interesting question is what we lose by deleting the ports.

- **Protocol.** C1 can check the vocabulary of two independently written
  peers across extracted helpers. A single iterator has one reply type.
  The ports also reject a foreign offer or a reused ticket at runtime.
  They still admit peers that both listen first, an extra request and
  a borrowed page that outlives its turn.
- **Ownership.** C3 needs both lines to start, a stop request when a
  peer leaves and a join that preserves a failed release. Existing scopes
  handle the latter two. The application knows which waits can start
  together. Neither the port types nor a scope can supply the missing
  greeting in a cycle.
- **Failure.** A failed cache read rejects the native exchange. A Yeet
  child reports `Rejected` with the same cause. The comparison checks
  that all seven routes stop at the failed read. A new driver would
  also have to account for scope cancellation and fallible cleanup.

Give the whole conversation one fork when it has one lifetime. Fork
individual requests when they actually need separate ownership. The
single child here ignores its signal during a read and cannot interrupt
a synchronous burst. Changing the boundary changes when cancellation
can take effect.

Reopen the API question if a second application needs independent
multi-message peers and the same rule for progress or ownership can
prevent a concrete mistake in both. The one-receipt loop and the
two-line switchboard need different rules today.

## C5 — One object for four roles

The [compact experiment](rendezvous.mts) keeps both peers
and their extracted helpers. Only the implementation of `send` and
`receive` changes. Each call creates a fresh offer or ticket.

1. The object is iterable. Its `[Symbol.iterator]()` returns itself.
2. It is the iterator. Its first `next()` opens the operation.
3. It is the suspended result. Synchronous `yield*` forwards that object
   with `done` false.
4. It is the message. Its `value` getter returns itself.

The port fixes `kind` and `id` once as read-only data properties on
each prototype. The shared base supplies `done: false`. Only the private
state and the offer's payload need space on each instance.

The second pull returns a separate completion. A receiver gets a fresh
result with the actual payload. Every successful sender returns the
same frozen `{ done: true, value: undefined }`. Keeping the two results
separate means a retained suspension never changes under its reader.

### Why the tickets stay fresh

Open two identical sends. Claim both in reverse order. Then try the
first receipt twice.

```ts
const firstTicket = park(a) // firstTicket: On<'receive', typeof demandId, number>
const secondTicket = park(b)
b.next(secondOffer)
a.next(firstOffer)
one.next(firstTicket)
assert.notEqual(firstTicket, secondTicket)
assert.throws(() => two.next(firstTicket), /Wrong receipt/)
```

Reusing a ticket would make that last acknowledgement valid. C5 keeps
the identity per claim and shares only the void completion. A static
block installs a function that can access the offer's private fields
inside this port factory. It checks the brand and open state before
recording the ticket. An old offer, an abandoned send and another port
with the same symbol all fail that check.

There is a deliberate limit to the substitution. A compact step is
itself a cursor. Pulling it again after completion throws. An exhausted
native generator returns another done result. If someone closes the
exposed step before the sender resumes, the sender must reject the next
pull. Returning a successful completion there would let it run past an
unacknowledged send. The peers still use `yield*` and the driver owns
all pulls during an exchange.

### What made the checker cheaper

The driver needs `next` and `return`. Describing just those operations
keeps the strict check on the input of `next` without comparing every
iterator helper. `Dual` projects the opposite direction, port identity
and original invariant payload together for each member. Comparing
both projections rejects missing operations on either side. Waits
contribute nothing. A widened symbol or direction invalidates the match.

The scheduler sees a `Wait` and its outcome. Only the peer sees the
iterable `Pause`. Moving the benchmark's generator control to a static
method also removes it from the instance shape. Both implementations
use those changes. The compiler fixtures check each factory separately.

Run `node lab/rendezvous.mts --compare --compact` or the same command
with Bun. The [measurements](benchmarks.md#compact-rendezvous) include
the ordinary iterator. Its single reply type still makes it the simpler
choice for this loop. C5 keeps C1's vocabulary checks, the loan boundary
and C2's suspension policy. It inherits the same limits on ordering,
escaped views and simultaneous waits.

## C6 — Can a receiver refuse a handoff?

In [The Last Negative](nightmare-darkroom.md) a printer claims a negative
and refuses it in the same turn. The ticket is genuine. Returning it
would tell the photographer that the printer accepted the negative.

The local `meet` driver checks the scope signal and the receiver's next
step before it acknowledges either sender. It delegates refusal to the
owning scope. C8 tightens when parked generators close. The same
rule protects the proof travelling back to the photographer.

Run `node lab/rendezvous.mts --nightmare` with and without
`--compact`. Both versions use the ports above. The
[ownership replay](nightmare-darkroom.md#who-owns-the-flush) shows why
the caller must choose whether to delegate the conversation directly
or start a separate child.

## C7 — Who can talk to whom?

**Delete the signal argument to `meet`.** Give the two peers opposite
roles when they need to be written independently. Keep the ordinary
scoped function when one author controls both turns.

### The winner hid a mistake

In a `forkRace`, let the losing child park on a read. Its sibling wins.
The loser gets the stop request and its read finishes with 42. The
parent is still live. The C6 call `yield* meet(parent, sender, receiver)`
was legal inside that child. Both calls below return the same winner.

| Inside the losing child                 | Observed events                      |
| --------------------------------------- | ------------------------------------ |
| `yield* meet(parent, sender, receiver)` | park → stop → read 42 → ack → closed |
| `yield* meet(sender, receiver)`         | park → stop → closed                 |

The first `acquire` already receives the signal of the scope registering
the cursor. Keeping that signal beside the cursor removes the choice
that let the sender continue. The caller still chooses whether to
delegate directly or fork. The driver creates no child, adds no wait
and needs no ambient context. This is the strongest result under
Articles III and V. It protects every spelling of the ports.

### Cross two wires carrying numbers

With C1's explicit `const redId = Symbol()` and `const blueId = Symbol()`,
TypeScript distinguishes the declarations. Move the declaration inside
a factory and try the same exchange.

```ts
const red = anonymous<number>()
const blue = anonymous<number>()
const same: Same<typeof red, typeof blue> = true // same: true
const crossed = meet(
  () => red.send(1),
  () => blue.receive(),
)
```

This compiles. Each call creates a fresh symbol at runtime, but both
results come from one declaration. The driver catches the mismatch
before delivery. The scope reports `Rejected` with the original
`Error('No matching peer')`. A wiring mistake is a defect. The printer
never got a chance to refuse.

| Candidate         | What the author writes                              | What breaks or survives                                                                                                      |
| ----------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Anonymous factory | `anonymous<number>()`                               | Two instances with the same payload pass the static check above.                                                             |
| Literal names     | `named<number>()('tray')`                           | Crossing tray and bin fails to compile. Two independent trays still compile and fail at runtime.                             |
| Callable iterable | `yield* offer(view)` and `yield* offer`             | Both infer correctly. So does `Array.from(offer)`, which pulls a receive without an answer and throws `Foreign offer`.       |
| One-way wire      | `wire<number>()((give, take) => …)`                 | Two nested uses of the same factory reject either crossing. The sender has no receive method. Each extra wire adds a binder. |
| Opposite roles    | `dialogue<number, number>()((client, server) => …)` | A peer cannot answer its own send, even with equal payloads. Each direction has one payload type.                            |

The callable combines a function with a `Symbol.iterator` method. Each
pull gets a fresh ticket, so replay protection survives. Making the
port itself look like a collection invites accidental consumption
under Article II. Keep the methods.

### Hide the identity, keep the check

The trick in `wire` is where the type parameter lives.

```ts
type Key<K extends symbol> = { readonly key: K }
function wire<T>() {
  return function <R>(
    use: <K extends symbol>(out: Out<Key<K>, T>, input: In<Key<K>, T>) => R,
  ) {
    const key = Symbol() // key: unique symbol
    const p = port<T>()(Object.freeze({ key }))
    return use(
      Object.freeze({ send: p.send }),
      Object.freeze({ receive: p.receive }),
    )
  }
}
```

The callback has to work for **every** key. Inside a second callback
the checker has no reason to equate its key with the first. Wrapping
the key in an object lets the matcher rule out a bare, widened
`symbol` even while `K` is generic. Invariance prevents assigning a
sender to a wider key type. The callback can return the paired driver
because its result no longer mentions either key.

This checks the connections visible in the types. A closure can still
retain a method or a borrowed view. Runtime identity, private brands
and one-use receipts still matter. The checker knows the vocabulary
of each peer and loses the order and number of uses.

### Give each peer its own half

`dialogue` bundles two opposite wires into two frozen objects. The
photographer gets the negative sender and the proof receiver. The
printer gets the other halves. With the closure counters omitted, the
entire connection reads as follows.

```ts
const exchangeProof = dialogue<Uint8Array, Proof>()
function roles(room: Room) {
  return exchangeProof((camera, lab) =>
    meet(
      () => shoot(room, camera),
      () => processFilm(room, lab),
    ),
  )
}

async function* visit(room: Room) {
  const opened = yield* press(room)
  const result = yield* roles(opened) // result: readonly [number, { developed: number }]
  return result
}
```

The [photographer](nightmare-darkroom.md#when-is-a-receipt-good) still
writes `yield* camera.send(negative.view)` and receives the proof at
`yield* camera.receive()`. Moving the inspection or verification into
a helper preserves the [exact exit](nightmare-darkroom.md#give-the-scope-both-peers).
`Unprintable`, `WrongFrame` and `Abandoned` stay in the body. `Jam`
stays in release. Both peer results survive in order.

```sh
node lab/rendezvous.mts --shapes
node lab/rendezvous.mts --shapes --compact
bun lab/rendezvous.mts --shapes
bun lab/rendezvous.mts --shapes --compact
bun run check
```

Each of the five candidates matches the ordinary scoped program on
32 schedules directly and 32 in a child, with both port implementations
on Node and Bun. The [executable](rendezvous.mts) compares
event order and exits, checks both peer closures and keeps the broken
race as a control. All five tie on these traces. The crossed wires and
the accidental collection are what separate them.

**Take the roles and the two-argument `meet` into C8.** Under Article I
the ordinary program still wins for one author. Independent peers gain
a check against wiring mistakes while retaining C6's refusal rule.
Keep `wire` as a local building block for protocols like C1's three
ports. No candidate has earned a public export. At this point the
peers can delegate only the driver's own waits and refusals alongside
handoffs. C8 tests what happens when Yeet operations enter the picture.

## C8 — When does the loan end?

**The receiver may read until it returns control to the driver.**
Its first visible suspension ends the turn. If that suspension is a
refusal, or the owner has stopped, the sender gets no receipt. Otherwise
the driver returns the ticket. The sender can reclaim the buffer
immediately. A decision made later needs its own message.

The [new darkroom run](rendezvous.mts) lends a one-byte
negative to the lab and a one-byte proof back to the camera. Each
sender uses a block that detaches the buffer as it leaves. The receiver
copies the number while the view is live. Each side tries the same
four operations as its first suspension.

### What the driver can see

An async generator can hide an entire operation inside a single
`next(offer)`. The native control delegates `attempt` to read the byte
behind a gate. While that gate is closed the pull is still pending.
The driver has no result to inspect and the view is still live.
That gives the order `start → read → ack → free`. A read waiting for
the receipt itself would stall.

Keep the peer synchronous. Let it yield a lazy request to `meet`.
The driver can now see the suspension **before** it calls the factory.
The local helper `during` delegates the factory's result with ordinary
async `yield*` in the owning scope. A successful reply goes back to
the requesting generator through a private variable. No additional
scope or implicit child enters the exchange.

```ts
const view = yield * port.receive()
const n = view[0]! // n: number
const checked = yield * during(() => attempt(() => verifyFrame(n)))
```

| Receiver's next move                              | What the probes observe                                                                                                              |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `yield* recover(left(dust), { Dust: refuse })`    | Synchronous refusal sees one byte. The sender unwinds and frees it without an acknowledgement.                                       |
| `yield* during(() => attempt(refuse))`            | The very same immediate refusal sees zero bytes. The sender already acknowledged and freed the loan.                                 |
| `yield* during(() => acquire(open, { release }))` | The opener runs after the sender frees the view. It receives the owning scope's signal. A successful late open still owes a release. |
| `yield* during(() => recover(pending, handlers))` | The asynchronous handler can use the copy. A handled tag disappears from the exit.                                                   |
| `yield* during(s => s.fork(worker))`              | The child starts after the receipt, gets its own signal and releases its handle before the peer resumes.                             |

The distinction is visible even when the work finishes immediately.
Synchronous recovery can complete without yielding anything to the
driver. `during` always yields a request. The factory delays only the
work it creates. An existing promise or an already started fork can
still be running. TypeScript cannot prevent a closure from retaining
the view. The driver returns the ticket and the sender decides when
to detach its own buffer.

### The printer needs a decision

The camera gets the proof and starts checking it. The check fails
with `Fogged`. Both versions return the same failure.

| Lab policy          | What happened to the proof                         |
| ------------------- | -------------------------------------------------- |
| Print on receipt    | inspect → ack → free → **print** → start → settled |
| Wait for permission | inspect → ack → free → start → settled             |

The repair adds a one-way `wire<'print'>()` beside the two loans.
The camera sends permission only after verification succeeds. The lab
parks at the receive. If verification fails or cancellation wins,
closing the parked lab skips the print.

```ts
const frame = yield * read('proof', camera, s) // frame: number
yield * allow.send('print')
return frame
```

This keeps the short loan. Holding the negative throughout a slow
check would force the sender to keep its buffer alive. In a program
with one author, simply put the print after the successful check.

### The last reader was still parked

C6 registered both cursors with `acquire` before their first pull.
Let one peer acquire a handle, send 42, then read the handle in its
`finally`. Its partner refuses. The scope releases in reverse order,
so the newer handle closes first. The peer observes a closed handle.

The driver now binds each registered frame with `using`. Leaving
`meet` drains both generators with `return()` while the handles are
live. The scope still covers an interrupted registration and reports
each finalizer defect once. The control reads `release → closed`.
The repaired version reads `live → release`. A request to start work
during forced cleanup becomes a suppressed defect. The outer
`finally` still runs and the work never starts.

### What survives delegation

The [executable](rendezvous.mts) checks the inferred exit
directly and through a fork. The names below stand for the tagged
errors. `Dust` is handled. `Jam` comes only from release.

```ts
type Report = Exit<
  Unprintable | Abandoned | Locked | Fogged | Scratched | Lost,
  readonly [number, number],
  Jam
> // Report: both peers' results and the caller's cleanup channel
```

A separate comparison puts all four operations inside one extracted
async generator. Both peers delegate the same helper that the ordinary
scope calls directly. The paired type adds only `Abandoned`. Both
versions scan 41 then 42 and release 42 then 41. They agree on success,
on a lost frame followed by a jam and on a failed child release.

That last case matters for `recover(job.join(), handlers)`. The handler
can repair a bare `Dust` refusal. If the child also spills during cleanup,
the outcome is `Suppressed` with `Dust` as its primary error and
`Rejected(Spill)` alongside it. The handler leaves that report intact.
The type checks exclude `Dust` only at the top level.

Each port implementation runs 35 cases directly and 35 with a child
owning the conversation. These include four successful round trips,
24 combinations of operation, direction and refusal or cancellation,
three refusals with failed cleanup and four interruptions with failed
cleanup. The checks compare the complete logs and the expected exits.

A cancelled operation settles before the join and never resumes its
peer. If an interrupted acquisition opens late and its release fails,
the direct owner reports `Aborted` with a suppressed `Jam`. Across an
interrupted child join the cause is `Rejected(Jam)` exactly once.
A fork inside either peer has that child boundary of its own.

```sh
node lab/rendezvous.mts --operations
node lab/rendezvous.mts --operations --compact
bun lab/rendezvous.mts --operations
bun lab/rendezvous.mts --operations --compact
bun run check
```

**Constitutional verdict.** Articles II and IV survive extraction.
The scope sees the original requests and typed failures. Article III
requires closing the peer frames before releasing their handles.
The receipt protects a single turn. A later business decision belongs
to the protocol under Article I. Keep the adapter local. The driver
still processes waits serially, and the scope still retains release
registrations after a conversation finishes. C9 tests that lifetime.

## C9 — How long does a conversation live?

**Give each conversation a child when its resources must close before
the next exchange.** Keep the choice at the call site. The service can
still own a press that stays open for the entire shift.

```ts
const [proof, n] = yield * s.fork(() => conversationFor(book, meet))
// proof: { read: number }
// n: number
```

The [experiment](rendezvous.mts) opens a reel inside the
photographer, sends frame 42 and waits for the printer's receipt.
The photographer reads the reel one last time in its `finally`.
The release detaches the reel's buffer. The service repeats this
exchange 2,048 times without closing its own scope.

There are three separate events to check.

1. Leaving `meet` closes both peer generators. The last reader still
   sees an open reel.
2. Leaving the acquiring scope releases the reel. With direct delegation,
   that scope is the service. With a joined fork, the service sees the
   receipt only after the child's cleanup.
3. The collector can reclaim each object once its last strong reference
   disappears. The [weak samples](benchmarks.md#conversation-lifetimes)
   track the generators, reel handles and distinct acquiring signals.

### A closed peer can still be reachable

The C8 scope needed a fallback release for a peer acquired just before
cancellation. Its registration held the cursor even after the block
had closed it. Clearing that field alone left **all 4,096 generators**
visible in the last sample with the service still open.

The driver had also cached both cursors for its synchronous loop.
An inline release callback could keep that enclosing environment alive
until scope exit. C9 puts the release function outside `meet`, reads
the cursor through the registered frame and clears the slot in
`finally`, even when `return()` throws. The frame saves any defect for
the scope to report once. It still closes a cursor if cancellation
prevented delivery to the block.

The next direct run showed zero peer generators and 2,048 open reels.
The parent still owns those releases and the small frame registrations.
A joined child per exchange brought peak open reels down to one. The
child alone also bounded C8's steady state. A blocked release shows
why clearing the cursors early still matters.

### Stop the loser during release

The printer refuses. Both peers close. The losing conversation starts
flushing its reel and waits. Only then can its sibling win `forkRace`.
The test waits for the loser's abort event before opening the gate.

```text
printer closed → photographer closed → release → stop → clean → joined
printer closed → photographer closed → release → stop → jam → joined
```

While stopped, the revised driver had zero sampled peers and one live
reel. The release read frame 42 after the gate opened. A clean release
let the winner through. A jam produced one `CleanupFailed` incident
with cause `Rejected(Jam)`. The service inspected each race with
`await job.join()` and stayed open for 128 interruptions, alternating
clean and failed releases. One more ordinary exchange succeeded.
No cleanup failure reappeared at service exit.

**Article III already has the lifetime operation we need.** Use the
existing fork when the conversation owns a reel. Delegate directly
when the surrounding scope should keep it. Hiding a fork inside
`meet` would change [cancellation during release](nightmare-darkroom.md#who-owns-the-flush).
No new public operation is necessary. A caller that retains a peer,
handle or closure can still keep it alive.

## C10 — Can a peer delegate a conversation?

[The Seal That Needed Its Own Proof](nightmare-seal.md) sends the lab
into an archive while the photographer waits for the proof. The same
`during` that delegates an acquisition can delegate another `meet`.
The inner ports stay private. A refusal or failed release can still
reach the photographer's scope.

The experiment compares 104 schedules per owner with ordinary Yeet
scopes. Both versions can block when the clerk needs a key that the
photographer will release only after seeing the proof. Moving one
message breaks the cycle. Choosing a child changes whether a spill
can prevent a print. Neither decision needs another operation.

## C11 — What earns a public contract?

**Keep the rendezvous local for 0.18.** Preserve the rule that a receiver
can refuse during its turn. For the archive, ordinary calls and the
existing scope can enforce that rule even when the caller extracts the
inspection. The [concurrency guide](recipes.md#keep-a-synchronous-decision-and-its-receipt-together)
shows the version to use in an application.

### Delete both conversations

In [the archive](nightmare-seal.md) the two pairs exchange four messages.
The lab always asks for the seal before offering a proof. That fixed
order lets one author replace the courier and clerk with a function,
and the lab and camera with another. Each can still acquire its own
resources, refuse, run the archive in a child and join its cleanup.

C10's ordinary program passed all 104 named schedules under each owner.
But there was an untested gap. Have the photographer queue a microtask
to turn the lights on **during** a successful inspection.

```ts
const accepted = yield * inspectProof(image(n)) // accepted: number
s.throwIfAborted()
print(accepted)
```

Inside an async generator, delegating to that synchronous generator
gives the queued microtask a turn before the next statement. In the
paired driver the inspection and the receipt happen on the same stack.
The choice is observable even when both scopes report `Aborted`.

| Placement of the decision                          | Events at the proof                  |
| -------------------------------------------------- | ------------------------------------ |
| Delegate the inspection inside the async generator | inspect → cancel                     |
| Paired synchronous peers                           | inspect → proof ack → print → cancel |
| Inspect an `Either` locally                        | inspect → proof ack → print → cancel |
| Synchronous receiver and acknowledgement callbacks | inspect → proof ack → print → cancel |

For this protocol a cancellation that arrives **during** inspection
vetoes the print. A cancellation queued for the next turn arrives too
late. A program that wants to give cancellation another turn can choose
the first behavior deliberately.

### Delete the helper too

The first reduction uses a local `deliver(owner, inspect, acknowledge)`.
It checks the owner before inspection, accepts a synchronous `Either`
and checks again before calling the acknowledgement on success. Its
type rejects an async decision, a promise or refusal wrapped inside a
success, a mismatched reply and an async acknowledgement.

It also reopens [C7's owner mistake](#c7--who-can-talk-to-whom).
Passing a live parent's signal from a cancelled race loser compiles.
The loser reads 42 and acknowledges it after the stop. Passing the
loser's signal prevents both events. The helper has no independent way
to tell which signal belongs to the caller.

The second reduction removes `deliver`. Use the signal already in the
scope body. Run an extracted synchronous inspection with `either`,
delegate a refusal and read a success directly. After joining a child,
check the parent before entering this block.

```ts
const check = either(() => inspectProof(image(n)))
if (check._tag === 'Left') return yield * check
s.throwIfAborted()
print(check.value) // check.value: number
```

Both reductions match the paired driver on all 208 schedules and eight
additional probes that queue cancellation during seal or proof
inspection, on acceptance or refusal, under each owner. Both reproduce
the dependency cycle and recover when the key moves earlier. All
versions infer the same [outer exit](nightmare-seal.md#constitutional-verdict).
The [ready exchange measurements](benchmarks.md#the-archive-contract)
favor the local check under both owners.

### What the deletion actually costs

| Constitutional question                      | Decision for 0.18                                                                                                                                                                                                            |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| I. What mistake becomes impossible?          | Independently written peers gain checked opposite roles, fresh receipts and detection of a missing partner. With a fixed call order there are no ports to cross. The ordinary program must report a missing seal explicitly. |
| II. Does extraction preserve the answer?     | The typed refusal survives. Keep the successful inspection and acknowledgement in one synchronous turn when their order matters.                                                                                             |
| III. Who owns the loan and the last release? | The sender owns the buffer. A scope owns acquired handles. An explicit fork gives the archive a shorter lifetime. A receipt cannot authorize a later print.                                                                  |
| IV. What escapes?                            | Both versions keep the refusal tags and release causes. Neither can prove a borrowed view stayed in its turn.                                                                                                                |
| V. Who makes progress?                       | The application knows who must give up the key first. Serial waits can block. An automatic fork changes observable cleanup and cancellation.                                                                                 |
| VI. Can the distinction be reproduced?       | Run the named schedules, queued cancellations, wrong-owner race and cycle with both implementations below.                                                                                                                   |

The strongest remaining case for a paired driver is two independently
authored protocols that both need to initiate transfers and suspend
inside their own helpers. The reductions give up that independence.
Reopen the public question when a concrete caller needs it and can
state how competing waits should progress. The experiments remain
executable without committing Yeet to a scheduler, port vocabulary or
second kind of scope.

```sh
node lab/rendezvous.mts --contract
node lab/rendezvous.mts --contract --compact
bun lab/rendezvous.mts --contract
bun lab/rendezvous.mts --contract --compact
bun run check
```

## C12 — Who gets the frequency?

[The Last Connection](nightmare-connection.md) takes up C11's challenge.
The operators have private sources, different algorithms and their own
suspension points. Each can start. Neither knows how many updates the
other will publish or whether its next update will reopen a route.

The decisive experiment was to **split publishing from accepting**.
An operator lends a packet with `yield` from its own iterator. A
synchronous inbox copies the two fields and returns an `Either`.
The neutral loop knows who has the frequency. The operators still
decide what to say and when to hand it over.

This exposed two distinct mistakes.

- A sender can stop the job inside `next()`. The paired driver prevents
  delivery. The loop needs a local check immediately after the pull.
- Both operators can agree to finish one turn early. Both versions
  report success with the wrong answer. Only the application's rule
  about quiet turns catches that mistake.

[Keep the rendezvous local](nightmare-connection.md#constitutional-verdict).
One scope and a loop keep the independent planners and agree on every
loan, receipt, stop and failed release across 56 schedules. The loop
also [costs less per journey](benchmarks.md#the-last-connection).

## C13 — Can the receiver lend something back first?

[The Map Without Colours](nightmare-palette.md) puts a second loan
inside the first. The printer sends a palette slot back to the
cartographer while it still needs the original map. Both senders
get receipts before the first colour arrives.

The paired implementation needs two application messages to say when
the lookup finished and when the map was printed. The smaller version
passes the lookup as a callback. Both put the tile in the scope that
outlives the printer's final read. Both agree across 22 schedules.

That settles the [0.18 decision](#what-goes-into-yeet). An independent
peer can determine the next request while an ordinary call determines
the lifetime of that request. A new public operation would need a
specific guarantee that survives deleting the protocol-specific rules.
