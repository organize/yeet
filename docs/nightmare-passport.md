[Guide](README.md) · [Nightmares](nightmares.md) · [Source](../examples/nightmare-passport.mts)

# The Passport Office of Nowhere

The office closed at five. The printer finished flushing at five past.
Ada has a stamp dated five past five. The clerk has a report saying her
application was cancelled. Both are telling the truth.

```sh
node examples/nightmare-passport.mts
bun examples/nightmare-passport.mts
```

The [experiment](../examples/nightmare-passport.mts) runs an ordinary
generator, checks the answers at both desks, then compares four ways to
run the office. All the machinery for asking questions lives in the example.

## What should the clerk receive?

```ts
function* clerk(name: string) {
  return yield* passport(name)
}

async function* office() {
  const stamp = yield* clerk('Ada') // stamp: Stamp
  const receipt = yield* invoice(stamp.serial) // receipt: Receipt
  return { stamp, receipt }
}
```

A passport needs a stamp. An invoice needs a receipt. The person running
the office decides how to do the printing and take payment. The clerk
can move into a helper without changing either answer.

Try writing the questions with two bare yields.

```ts
async function* counter() {
  const stamp: Stamp = yield 'passport'
  const receipt: Receipt = yield 'invoice'
  return { stamp, receipt }
}
// counter() → AsyncGenerator<'passport' | 'invoice', Manifest, Stamp & Receipt>
```

TypeScript has one input type for every call to `next`. With
`Stamp = { serial: number }` and `Receipt = { paid: number }`, the inferred
intersection requires **both** fields on each reply. A union would let the
caller send the wrong answer to either desk.

## Let each question check its own answer

The office yields a question with a literal `kind`, an input and a
`reply` function. Narrowing the question narrows all three together.

| Question | Input         | Argument to `reply` | Value of `yield*` |
| -------- | ------------- | ------------------- | ----------------- |
| Passport | Name          | `{ serial: 3 }`     | `Stamp`           |
| Invoice  | Serial number | `{ paid: 3 }`       | `Receipt`         |

Each call to `reply` produces an object. Both desks expose the same opaque
`Reply` type to `next`. The suspended helper keeps the typed object and
checks that the caller sent that very object back. Only then does it
return the payload. This works through native `yield*` delegation, including
a synchronous clerk inside an asynchronous office.

The compiler rejects a receipt passed to the passport question. It still
allows `next()` without an argument, and two visits to the same desk have
identical types. The example rejects missing, stale, repeated and late
answers at runtime. Identity checks do not validate untyped payloads.
Use a schema at an untrusted boundary.

## Who may send the stamp?

The driver opens the office with `acquire`. For each question it delegates
a fork, then checks the parent's signal just before handing the answer
back. The printer belongs to the child. Its flush must finish before the
child can deliver a successful stamp.

```ts
function resume<T>(reply: (value: T) => Reply, value: NoInfer<T>) {
  s.throwIfAborted()
  return source.next(reply(value))
}
// T: the answer type required by the current question
```

The driver infers `Exit<Busy | Declined, Manifest, Jam>`. A clean refusal
leaves the passport unstamped. A jam after printing gives `CleanupFailed`.
A jam after a refusal gives `Suppressed` with `Busy` primary. If the bank
declines later, Ada already has her stamp. Cancellation cannot erase it.

Remove the signal check. Let the printer finish its work, cancel the parent
during the flush, then let the flush succeed. The child can still deliver a
success. Both parent exits say `Aborted`. Only the log shows the difference.

```diff
  offer
  cancel
  flushed
- stamped
  close
```

The guard protects the call to `next(reply)`. It cannot revoke a reply
already sent or interrupt arbitrary code inside the producer. On early
exit the driver [keeps calling return](streams.md#closing-a-stream) if the
night clerk asks another question in a finalizer. The outer door closes
without giving the night clerk another stamp.

## Is a new operation worth it?

**Keep the sequence check. Keep the reply driver local to the example.**
A reader such as `consume` can report success after sending `undefined`
where the producer required a stamp. [Rejecting that call](streams.md#when-the-producer-expects-a-reply)
prevents a silent mistake at an existing boundary.

Now delete the two questions. The caller can give each child its input
directly and keep the cancellation check at the point of delivery.

```ts
async function* visit(s: ScopeSignal) {
  const stamp = yield* s.fork(print('Ada')) // stamp: Stamp
  s.throwIfAborted()
  log.push('stamped')
  const receipt = yield* s.fork(pay(stamp.serial)) // receipt: Receipt
  s.throwIfAborted()
  log.push('paid')
  return { stamp, receipt }
}
```

The same `Exit<Busy | Declined, Manifest, Jam>` reaches the caller. The
printer still closes before the stamp is issued. Direct calls also remove
the possibility of sending a reply to a previous question. The identity
checks in the driver solve a problem that comes with the cursor.

The handwritten version, direct forks and both reply drivers agree on
the exit and log across **26 schedules**. The test varies printer refusal,
jam, bank refusal and the position of cancellation relative to the stamp,
flush and payment gates. A separate shutdown test exercises a suspended
finalizer. This covers the named gates, not arbitrary asynchronous code.

The [measurements](benchmarks.md#passport-office) give a reason to simplify
even when the caller really does need a cursor. Here the producer does no
I/O. Making it synchronous saves 14 microtask ticks on success while the
children still run asynchronously. Both drivers cost more than direct calls.

[The next incident](nightmare-telegram.md) gives control to a scanner
that takes back its page when the callback returns. Now the producer has
a reason to suspend between questions. Can the clerk still use ordinary
functions?
