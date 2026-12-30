[Guide](README.md) · [Nightmares](nightmares.md) · [Source](../examples/nightmare-telegram.mts)

# The Telegram That Said NO

The harbour master asks when to open the lock. The answer is **NOW**.
Two letters come off the wire. The telegraph office erases the original.

Both versions of the office report the same cancellation. Only one still
has the telegram.

```sh
node examples/nightmare-telegram.mts
bun examples/nightmare-telegram.mts
```

## Whose turn is it?

The [passport clerk](nightmare-passport.md) could call the printer
directly. Here the host calls us. This experiment models a scanner that
lends the relay a page for one callback. The callback has to return the
first printer command before it exits. The scanner then transfers the
page's `ArrayBuffer`, detaching the view. Try handing it to a fork.

```ts
function scan<T>(interrupt: (page: Uint8Array) => T) {
  const page = new Uint8Array([78, 79, 87]) // NOW
  try {
    return interrupt(page)
  } finally {
    page.buffer.transfer()
  }
}

const result = await scoped(async function* (s) {
  const page = yield* scan((bytes) => s.fork(() => right(bytes)))
  return page.byteLength
})
// result: Exit<never, number>
// Right(0)
```

An ordinary promise reader sees zero bytes too. Copying saves the bytes.
It still takes a synchronous callback to produce the next command in
time. The relay decodes the three ASCII bytes on that stack and keeps
only the text.

The printer can accept any nonempty prefix. The next offer depends on its
answer. A write of `NOW` might finish immediately or leave `OW` or `W`.
The printer decides when it will call back.

| Question    | Reply at the host boundary | Value inside the relay |
| ----------- | -------------------------- | ---------------------- |
| Read a page | `Uint8Array`               | Decoded `string`       |
| Write text  | Accepted character count   | Checked `number`       |

## Keep the line through a short write

A function that declares `using` and returns a write command gives up the
printer line before the first acknowledgement. A synchronous generator
can hold the line in a suspended block.

```ts
function* sendAll(text: string, reserve: Reserve) {
  using _line = reserve()
  let sent = 0
  while (sent < text.length) sent += yield* write(text.slice(sent))
  return sent // sent: number
}

function* relay(reserve: Reserve) {
  const text = yield* read() // text: string
  return yield* sendAll(text, reserve)
}
```

The host sees a discriminated command with a typed `reply` function.
Internally the generator has one `TNext`, a union of page and count
answers. Each extracted question checks its own tag. The example sends
a count to a suspended read to show exactly where that check matters.

The parent scope owns the connection. Closing it calls `return` on the
relay, which delegates to the suspended `sendAll` and disposes the line.
This particular finalizer never yields. A child scope owns the last
write and its fallible flush. The parent checks cancellation before
delivering the count. The inferred exit is
`Exit<OutOfPaper, string, Jam>`.

## One acknowledgement too many

The first two writes each accepted one character. A second copy of the
acknowledgement for `OW` arrives while `W` is outstanding. Both commands
expect a number. Both would accept `1`. A driver that calls the current
command's `reply` has just turned an old event into a fresh answer.

| Check before resuming | Paper | Events in the failing replay                             |
| --------------------- | ----- | -------------------------------------------------------- |
| Command kind only     | NO    | duplicate → free line → erase → cancel → flushed → close |
| Same issued command   | NO    | duplicate → cancel → flushed → free line → close         |

Capture the command when issuing the write. Ignore the callback if the
connection has closed or `issued !== current`. Do this **before** calling
`reply`. Even a fresh [passport receipt](nightmare-passport.md#let-each-question-check-its-own-answer)
would certify the wrong count if the driver minted it at that point.

This assumes the host can associate a callback with a write. A wire
carrying only anonymous counts needs its own correlation mechanism.

## Did replies earn a public operation?

**Keep the synchronous generator local.** It preserves the loop and the
lifetime of `using` through extraction. The handwritten callback version
also passes by carrying the unsent suffix and explicitly releasing the
line on completion or close. Both versions need the same check at the
point where an external acknowledgement enters the program.

The [executable comparison](../examples/nightmare-telegram.mts) replays
the broken case against callbacks, then compares exits, printed text and
events across **48 schedules**. It varies paper supply, flush failure and
the order of duplicate delivery, cancellation, transmission and flush.
It checks that the line is freed once after flush, a jam survives once,
and the office erases the message exactly on success. Separate checks
cover all four partitions of three letters, invalid counts and late replies.

The scope still has a job here. It joins the final write and accounts for
its release. The synchronous exchange adds no awaits between the scanner
and the first offer. [Fork measurements](benchmarks.md#fork-suspension)
show where the remaining turns go.
