[The Nightmares](nightmares.md) · [Run the program](../examples/nightmare-korvatunturi.mts)

# The Night Shift at Korvatunturi

On the morning of the 25th the Chief Elf counts the toys. Every toy should
be in stock, on the shelf or gone with the sleigh. This year a pair of
mittens is on bench two, unwrapped. Nothing went wrong last night. It was
clear, the glue was dry, the post was on time and every elf reported success.

The Chief Elf would like to know who was holding the mittens at midnight.

```sh
node examples/nightmare-korvatunturi.mts trace
```

## The night, in order

| Who            | Does what                                                   | With                                         |
| -------------- | ----------------------------------------------------------- | -------------------------------------------- |
| The North Pole | Opens the Book once, for both desks                         | `resource({ sleigh, archive })`, `.shared()` |
| The stable     | Harnesses Rudolph and Comet, keeps whoever is ready first   | `resource.first`, `resource`, `spawn`        |
| Rudolph's nose | Stays lit for as long as his team is out                    | A monitor spawned beside the harness         |
| The post       | Delivers one sack. One letter is smudged with gingerbread   | `ndjson`                                     |
| The archivist  | Stamps every letter, two at most behind the workshop        | `broadcast` with `maxLag: 2`                 |
| Three elves    | Read, check the Book, find a chimney, glue and wrap         | `forkEach`, `parse`, `ensure`, `forkFirst`   |
| The glue       | Is sometimes wet. Each attempt gets a fresh bench           | `retry` on `GlueWet`                         |
| The foreman    | Loads gifts as they are handed over and files every refusal | `recover`                                    |
| Midnight       | Is a moment, not a duration                                 | `deadline`, `recover` on `Timeout`           |
| Mrs. Claus     | Reads the night's report from Rovaniemi the next morning    | `exitSchema`, `match`                        |

A clean night ends at 11 ms. So does midnight. The clock starts eleven
milliseconds before Christmas Day. By the time the team is harnessed,
some of that time is gone.

```ts
const midnight = Temporal.PlainDateTime.from('2026-12-25T00:00')
const opening = midnight.subtract({ milliseconds: 11 })

// After harnessing, read the scheduler's virtual clock.
const current = opening.add({ milliseconds: now() })
const remaining = current.until(midnight) // remaining: Temporal.Duration
```

Pass that `Temporal.Duration` to `deadline` as `ms`. A fresh eleven
milliseconds here would let the workshop run past midnight. The callback
returns `workshop.broadcast(…)` directly, so the same deadline covers both
the archivist and the elves.

The elf accepts `row: Either<E, unknown>`. The workshop supplies `E`
from the sack when it passes `elf` to `forkEach`. A smudged letter still
arrives as `ParseError`, a vague wish as `InvalidInput`. The elf can change
jobs without carrying a list of everything that can go wrong in the post.

## Who was holding the mittens

The scheduler has a budget of 300 seeded nights. On the first it tries the order
nobody plans for. The last glue dries at 11 ms and midnight strikes at 11 ms,
and midnight goes first. The shrinker then removes every fault it can.
What remains is a clear night with no fault at all.

Ask for a [passing comparison](testing.md#compare-a-failure-with-a-passing-run).
The two replays agree right up to 11 ms. Let the glue dry first and the
mittens reach Tuomas on the sleigh. Let midnight go first and they stay
on the bench. Both shifts report success. The First Law catches the
difference by checking where each toy actually ended up.

The bare-handed elf takes the mittens from stock, waits for the glue and
handles the failure it expected. Wet glue? Put the toy back. Midnight is
not wet glue. The deadline cancels the elf mid-wait, its generator unwinds
and nobody puts the mittens anywhere.

```ts
function pick(name: string) {
  if (grip === 'bare hands') return take(name)
  return acquire(
    () => take(name),
    (toy) => move(name, 'bench', toy.wrapped ? 'shelf' : 'stock'),
  )
}

async function* wrap() {
  const toy = yield* pick(letter.toy)
  // toy: { name: string; wrapped: boolean }
  // Wait for the glue before moving the toy to the shelf.
}
```

Replay the same decisions with the toy acquired by the attempt. The log
gains one line at 11 ms: `put the mittens back in stock`. The bench is
released on every exit: success, wet glue, midnight, a forged letter.
The bare-handed version has to remember each of those separately.

Both versions make exactly the same scheduling decisions. Only the cleanup
differs, which is why the saved schedule replays against the repair at all.

## The other nights

With the repaired grip the program samples another 300 nights. Each is
replayed with tracing on and must leave nothing pending. Its result is
sent to Rovaniemi as JSON and decoded against the failures Mrs. Claus is
prepared to read.

| Incident           | What happens                                                                    | The caller sees                        |
| ------------------ | ------------------------------------------------------------------------------- | -------------------------------------- |
| Clear              | Rudolph's team is ready first. Comet's is unharnessed before the workshop opens | `Right`                                |
| Fog                | Rudolph's nose dims while the harness is buckled. Comet takes the sleigh        | `Right`                                |
| Tangle             | The sleigh leaves. Unharnessing tangles the reins                               | `TangledReins` from a typed release    |
| Forgery            | The archivist finds a letter from Elf #42 asking for a week off                 | `Forgery`, after every elf has stopped |
| Forged and tangled | Both                                                                            | `Suppressed(Forgery, [TangledReins])`  |

If an elf reaches the forged letter first, it files `NotInCatalogue`: the
workshop does not make weeks off. The archivist's `Forgery` is what cancels
the broadcast, and every elf with it.
On 172 of the 300 nights midnight arrives before the last gift. Those
gifts wait on the shelf. They were wrapped but never handed over.

## What the First Law checks

- No toy is left on a bench.
- Every gift in the sleigh was handed to the foreman, once.
- No child gets two stockings. Ilmari, who drummed at 5am all year, gets none.
- No reindeer is still harnessed after the night.
- The Book was opened once and closed once. Remove `.shared()` and the
  replay against the repair reports a `Paradox`.

The incident, the globe and the glue are independent calls to `choose`.
On 208 nights a non-default incident coincides with both a cloudy globe
and wet glue. The shrinker can remove all three from the counterexample.
That leaves midnight.

Mrs. Claus lists tangled reins once. The decoder accepts them as the
whole report or as a footnote to the archivist's complaint.

```ts
const nightReport = exitSchema({
  value: z.array(z.string()),
  error: z.object({ _tag: z.literal('Forgery') }),
  release: z.object({ _tag: z.literal('TangledReins'), team: z.string() }),
})
// nightReport: ExitSchema<{ _tag: 'Forgery' }, string[], { _tag: 'TangledReins'; team: string }>
```

[Bounded workers](concurrency.md#bounded-workers) ·
[Broadcast one source](concurrency.md#broadcast-one-source-to-named-consumers) ·
[Keep the first working connection](concurrency.md#keep-the-first-working-connection) ·
[Shrink a failing schedule](testing.md#shrink-a-failing-schedule)
