import assert from 'node:assert/strict'

import {
  acquire,
  spawn,
  deadline,
  cleanupFailed,
  left,
  match,
  recover,
  retry,
  right,
} from '../src/index.ts'
import { checkSchedules, schedule, type Controls } from '../src/testing.ts'

// Joulusauna
//
// On Christmas Eve at Korvatunturi the sauna is heated before dinner, as it
// is in every house in Finland. The elves bathe in shifts, three to a bench.
// Joulupukki goes in first and stays the longest. He always has.
//
// The sauna has a keeper, the saunatonttu. He has two rules. Nobody whistles
// on his benches. And nobody, ever, sits on a bench after the fire is out.
//
// Last year somebody whistled. Everyone was sent out, the fire was put out,
// and at half past eight Joulupukki was found on the top bench, in the dark,
// wondering where everybody had gone.
//
//   node examples/nightmare-joulusauna.mts         the evening, summarized
//   node examples/nightmare-joulusauna.mts trace   the repaired evening, traced

const elves = ['Aino', 'Eero', 'Venla', 'Onni', 'Lumi']

// The ham comes out of the oven at nine. Nobody is late for the ham.
const dinner = Temporal.Duration.from({ milliseconds: 9 })
const strike = Temporal.Duration.from({ milliseconds: 1 })
const turn = Temporal.Duration.from({ milliseconds: 2 })
const longBath = Temporal.Duration.from({ milliseconds: 6 })

// Some years the damper sticks. Nobody knows until they try to close it.
type Damper = 'smooth' | 'stuck'

// Who is responsible for putting the fire out?
type Keeper = 'the block' | 'the sauna' | 'the attendant'

function evening(keeper: Keeper) {
  return async ({ signal, choose, sleep, now }: Controls, damper: Damper) => {
    const log: string[] = []
    const say = (line: string) => log.push(`${now()}ms ${line}`)
    const bench = new Set<string>()
    const cold: string[] = []
    let burning = false

    // Putting the fire out is the saunatonttu's moment of truth. Whoever is
    // still on a bench at that moment is sitting in a cold sauna.
    function putOut() {
      burning = false
      cold.push(...bench)
      say(
        bench.size
          ? `the fire goes out on ${[...bench].join(', ')}`
          : 'the fire goes out',
      )
      // The damper is closed last, once the embers are dark.
      return damper === 'stuck'
        ? left({ _tag: 'DamperStuck' })
        : right(undefined)
    }

    // The stove can close itself, the way any JavaScript resource can. But a
    // native disposer has nowhere to put a stuck damper. It falls on the floor.
    function stove() {
      burning = true
      say('the stones are hot')
      return {
        async [Symbol.asyncDispose]() {
          putOut()
        },
      }
    }

    // Birch from the north shed is sometimes damp. A wasted match costs
    // nothing, so try again. Each attempt starts with a clean hearth.
    function light(sauna: AbortSignal) {
      return retry(
        { signal: sauna, attempts: 3, on: ['WetWood'], backoffMs: strike },
        async function* (hearth) {
          await sleep(strike, hearth)
          return yield* choose(right('crackle'), left({ _tag: 'WetWood' }))
        },
      )
    }

    // Joulupukki takes the top bench and is in no hurry. He is not part of
    // any shift. Somebody will have to tell him when it is over.
    async function joulupukki(corner: AbortSignal) {
      bench.add('Joulupukki')
      say('Joulupukki takes the top bench')
      await sleep(longBath, corner)
      bench.delete('Joulupukki')
      say(
        corner.aborted ? 'Joulupukki is fetched' : 'Joulupukki has had enough',
      )
      return right('warm')
    }

    // An elf sits for two minutes and leaves in one of three moods. Too hot
    // is fine: there is snow outside. Whistling is not fine.
    async function* bathe(elf: string, seat: AbortSignal) {
      bench.add(elf)
      try {
        await sleep(turn, seat)
        seat.throwIfAborted()
        const mood = await choose('content', 'too hot', 'whistling')
        if (mood === 'whistling') {
          say(`${elf} whistles`)
          return yield* left({ _tag: 'Whistled', elf })
        }
        if (mood === 'too hot') return yield* left({ _tag: 'TooHot', elf })
        return elf
      } finally {
        bench.delete(elf)
      }
    }

    const evening = deadline({ signal, ms: dinner }, async function* (sauna) {
      yield* light(sauna)

      // Who keeps the stove?
      //
      // The block keeps the stove with `await using`. The fire goes out when
      // this generator finishes, whichever way it finishes.
      //
      // The sauna keeps the stove with `acquire`. The fire goes out when the
      // sauna closes, and the sauna closes after the last person in it,
      // whoever brought them in.
      await using _ = keeper === 'the sauna' ? undefined : stove()
      if (keeper === 'the sauna') yield* acquire(stove, { release: putOut })

      // A third keeper can fetch Santa before the block puts out the fire.
      // The child still belongs to the sauna if he fails.
      const stop =
        keeper === 'the attendant' ? new AbortController() : undefined
      const santa = yield* spawn(
        stop
          ? (s) => joulupukki(AbortSignal.any([s, stop.signal]))
          : joulupukki,
      )
      await using _attendant = stop && {
        async [Symbol.asyncDispose]() {
          stop.abort()
          await santa.join()
        },
      }

      // Three to a bench, in order of arrival. Whoever is too hot rolls in
      // the snow and counts as bathed. A whistle ends the evening for all.
      let bathed = 0
      for await (const { result } of sauna.forkEach(
        elves,
        { concurrency: 3 },
        bathe,
      )) {
        yield* recover(result, {
          TooHot: ({ elf }) => {
            say(`${elf} rolls in the snow`)
            return right(elf)
          },
        })
        bathed++
      }

      // Wait for the old man before leaving. It's only polite.
      yield* santa.join()
      return bathed
    })

    // If the ham is ready first, the evening is over. Everyone to the table.
    const result = await recover(evening, {
      Timeout: () => {
        say('the ham is ready')
        return right(0)
      },
    })
    return { result, bench, cold, burning, log, damper }
  }
}

type Evening = Awaited<ReturnType<ReturnType<typeof evening>>>

// The saunatonttu's second rule, and what it implies.
function saunatonttu({ cold, bench, burning }: Evening) {
  if (cold.length) return left({ _tag: 'ColdBench', who: cold })
  if (bench.size) return left({ _tag: 'StillInside' })
  if (burning) return left({ _tag: 'FireLeftBurning' })
  return right(undefined)
}

// Every match and every elf gets an independent choice. Shrink the
// damper separately so the whistle can be replayed with a working stove.
const evenings = (seed: number) => ({
  seed,
  maxRuns: 200,
  generate: (random: () => number): Damper =>
    random() < 0.5 ? 'smooth' : 'stuck',
  smaller: (damper: Damper) => (damper === 'stuck' ? ['smooth' as const] : []),
})

// Last year's sauna, kept by the block.
const lastYear = evening('the block')
const found = await checkSchedules(lastYear, saunatonttu, {
  ...evenings(2412),
  shrink: true,
  maxContrasts: 8,
})
assert.equal(found._tag, 'Left')
assert.equal(found.error._tag, 'Violation')
const broken = found.error
assert.equal(broken.error._tag, 'ColdBench')
console.log(
  `Evening ${broken.runs}, ${broken.input} damper: ` +
    `${broken.error.who.join(', ')} left in a cold sauna.`,
)

// Same stove, same damper. Eero keeps quiet and the bath continues.
const quiet = broken.contrast?.passing
assert.ok(quiet)
assert.equal(quiet.input, broken.input)
const peaceful = await schedule(lastYear, { replay: quiet, trace: true })
assert.equal(peaceful._tag, 'Right')
assert.deepEqual(peaceful.value.snapshot?.pending, [])
assert.deepEqual(peaceful.value.outcome, quiet.outcome)
assert.deepEqual(quiet.outcome.result, right(elves.length))
assert.equal(saunatonttu(quiet.outcome)._tag, 'Right')
console.log('  Without the whistle all five elves make it to dinner.')

// The same evening, the same whistle, kept by the sauna.
const thisYear = evening('the sauna')
for (const keeper of [lastYear, thisYear]) {
  const run = await schedule(keeper, { replay: broken, trace: true })
  assert.equal(run._tag, 'Right')
  const { outcome, snapshot, timeline } = run.value
  assert.deepEqual(snapshot?.pending, [])
  assert.equal(
    saunatonttu(outcome)._tag,
    keeper === lastYear ? 'Left' : 'Right',
  )
  console.log(`  ${keeper === lastYear ? 'last year' : 'this year'}:`)
  console.log(`    ${outcome.log.slice(-4).join(' → ')}`)
  if (keeper === thisYear && process.argv[2] === 'trace') console.log(timeline)
}

// Replay both orders with a stuck damper. The whistle changes where
// the release failure belongs. It must never silence it.
const stuck = { _tag: 'DamperStuck' }
const both = {
  _tag: 'Suppressed',
  error: { _tag: 'Whistled', elf: 'Eero' },
  suppressed: [{ cause: stuck }],
}
for (const [night, failure] of [
  [quiet, cleanupFailed([stuck])],
  [broken, both],
] as const) {
  const run = await schedule(thisYear, {
    replay: { input: 'stuck', replay: night.replay },
  })
  assert.equal(run._tag, 'Right')
  assert.equal(saunatonttu(run.value.outcome)._tag, 'Right')
  assert.deepEqual(run.value.outcome.result, left(failure))
}

// Fetching Santa early fixes the cold bench. A native disposer still
// cannot return the stuck damper to the caller.
for (const night of [quiet, broken]) {
  const run = await schedule(evening('the attendant'), {
    replay: { input: 'stuck', replay: night.replay },
    trace: true,
  })
  assert.equal(run._tag, 'Right')
  assert.deepEqual(run.value.snapshot?.pending, [])
  assert.equal(saunatonttu(run.value.outcome)._tag, 'Right')
  assert.deepEqual(run.value.outcome.result, night.outcome.result)
}

// Now every kind of evening, kept by the sauna. In the morning the
// saunatonttu gives his verdict. He has one for every way an evening ends.
const verdicts = new Map<string, number>()
const checked = await checkSchedules(
  thisYear,
  (night) => {
    const { result, damper } = night
    const verdict = match(result, {
      Right: (bathed) =>
        bathed ? `${bathed} warm elves at dinner` : 'saved by the ham',
      Whistled: ({ elf }) => `${elf} whistled`,
      WetWood: () => 'three wet matches',
      CleanupFailed: ({ failures }) =>
        failures[0].cause._tag === 'DamperStuck'
          ? 'mind the damper'
          : 'something nobody planned for',
      Suppressed: ({ error, suppressed }) =>
        `${error._tag}, then ${suppressed.map((s) => s.cause._tag).join(', ')}`,
      Aborted: () => 'called off',
      Rejected: () => 'something nobody planned for',
    })
    verdicts.set(verdict, (verdicts.get(verdict) ?? 0) + 1)

    // Three wet matches leave no fire to put out and no damper to close.
    if (result._tag === 'Left' && result.error._tag === 'WetWood') {
      assert.deepEqual(night.log, [])
    } else if (damper === 'stuck')
      assert.match(JSON.stringify(result), /DamperStuck/)
    return saunatonttu(night)
  },
  evenings(1224),
)
assert.equal(checked._tag, 'Right')
assert.ok(verdicts.has('three wet matches'))

const sorted = [...verdicts].sort(([a], [b]) => a.localeCompare(b))
for (const [verdict, times] of sorted) console.log(`${verdict}  ×${times}`)
console.log(`${checked.value.runs} Christmas Eves. Nobody sat in a cold sauna.`)
