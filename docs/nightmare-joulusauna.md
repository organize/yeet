[The Nightmares](nightmares.md) · [Run the program](../examples/nightmare-joulusauna.mts)

# Joulusauna

On Christmas Eve at Korvatunturi the sauna is heated before dinner. The
elves bathe three to a bench. Joulupukki takes the top bench early and
stays the longest. The saunatonttu, who keeps the sauna, has two rules:
nobody whistles, and nobody sits on a bench after the fire is out.

Last year Eero whistled at 3 ms. Everyone was sent out and the fire was put
out. Joulupukki was still on the top bench.

```sh
node examples/nightmare-joulusauna.mts trace
```

Ask for a [passing comparison](testing.md#compare-a-failure-with-a-passing-run).
Keep the same damper and the same three elves on the benches. At 3 ms
Eero stays quiet. All five elves bathe, Joulupukki leaves of his own
accord at 7 ms and the fire goes out in an empty sauna.

## Two keepers, one stove

The stove can close itself, so both versions use the same object.

```ts
async function* tendStove() {
  await using fire = keeper === 'the sauna' ? undefined : stove()
  // fire: { [Symbol.asyncDispose](): Promise<void> } | undefined
  if (keeper === 'the sauna') yield* acquire(stove, { release: putOut })
  // Start Joulupukki and run the bathing rounds here.
}
```

`await using` ties the fire to the generator's block. When Eero's whistle
ends the loop, the block ends and the fire goes out. Joulupukki is not part
of the block. He was `spawn`ed into the sauna, and the sauna fetches him
only after the body has finished.

`acquire` ties the fire to the sauna itself. The sauna fetches Joulupukki
first and puts the fire out last. Replay last year's whistle and only two
lines swap places:

```
last year   3ms Eero whistles → 3ms the fire goes out on Joulupukki → 3ms Joulupukki is fetched
this year   3ms Eero whistles → 3ms Joulupukki is fetched → 3ms the fire goes out
```

The elves were never in danger. The `forkEach` loop closes before the block
does, and closing it waits for every elf to leave. Only work owned by the
scope, not by the loop, outlives the block.

## Send an attendant

Can the block keep the stove if somebody promises to fetch Joulupukki?
The attendant gives him a second signal with `AbortSignal.any`. An
`await using` declaration after the stove runs its disposer first.
It signals him to leave and waits for `santa.join()`.

Replay Eero's whistle and the quiet evening with the damper stuck. Both
end with an empty sauna. Both return exactly what they did with a working
damper. The attendant solved the timing problem and missed the repair bill.

## The damper

The damper is closed last. Some years it sticks. `putOut` returns
`DamperStuck` when it does. A native disposer has nowhere to put a returned
failure, so last year's stuck damper would have vanished without a word.
The sauna's typed release reports it whenever the stove was lit, alone or behind
whatever ended the evening first:

| Evening                 | The saunatonttu says         |
| ----------------------- | ---------------------------- |
| Nothing unusual         | `5 warm elves at dinner`     |
| Damp birch, then dinner | `saved by the ham`           |
| A whistle               | `Venla whistled`             |
| A stuck damper          | `mind the damper`            |
| A whistle and a damper  | `Whistled, then DamperStuck` |
| The ham and a damper    | `Timeout, then DamperStuck`  |

Replay both evenings with the repaired keeper and a stuck damper.
On the quiet evening `CleanupFailed` reports one `DamperStuck` incident. On the other,
Eero's whistle cancels the bath. The damper still sticks, this time in
the list of suppressed failures. Both evenings pass the empty-bench check.

The verdict is a `match` over the evening's `Exit`. Remove one handler and
TypeScript names the case you forgot.

## What the program checks

Every match can be wet. Every elf can whistle. The damper is drawn from
the seed. Last year's sauna fails on evening three and shrinks to a
working damper. This year's sauna passes 200 evenings. Nobody stays on a
bench and the fire always goes out.

On 27 evenings all three matches are wet. There is no fire to put out
and nobody has touched the damper. The only possible verdict is `WetWood`.

One wet match delays the evening by two ticks. Joulupukki's exit and
the ham can now arrive together. When the ham wins, `deadline` cancels
the sauna and Joulupukki is fetched before the fire goes out.

[Who should close the press?](architecture.md#who-should-close-the-press) ·
[Start a child with typed failures](concurrency.md#start-a-child-with-typed-failures) ·
[Return a failure from release](concurrency.md#return-a-failure-from-release)
