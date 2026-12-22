import assert from 'node:assert/strict'
import { z } from 'zod'

import {
  acquire,
  spawn,
  deadline,
  ensure,
  left,
  match,
  recover,
  resource,
  retry,
  right,
  scoped,
  type Either,
  type ScopeSignal,
} from '../src/index.ts'
import { exitSchema, parse } from '../src/schema.ts'
import { ndjson } from '../src/stream.ts'
import { checkSchedules, schedule, type Controls } from '../src/testing.ts'

// The Night Shift at Korvatunturi
//
// Every toy in the workshop is in exactly one place: in stock, on a bench,
// wrapped on the shelf or in the sleigh. The elves call this the First Law.
// The Chief Elf counts the toys on the morning of the 25th. Last year a
// kantele was found glued to bench three, unwrapped, humming to itself.
//
// One sack of letters arrives from the post office. The archivist stamps
// every letter into the Book. Three elves make gifts. The first reindeer team
// to be ready stays harnessed until the sleigh leaves. The sleigh leaves at
// midnight, whatever is still on the benches.
//
//   node examples/nightmare-korvatunturi.mts         the nights, summarized
//   node examples/nightmare-korvatunturi.mts trace   with the repaired timeline

// The virtual clock starts eleven milliseconds before Christmas Day.
const midnight = Temporal.PlainDateTime.from('2026-12-25T00:00')
const opening = midnight.subtract({ milliseconds: 11 })
const tick = Temporal.Duration.from({ milliseconds: 1 })
const glueTime = Temporal.Duration.from({ milliseconds: 2 })
const atlasTime = Temporal.Duration.from({ milliseconds: 3 })
const noseLight = Temporal.Duration.from({ seconds: 10 })
const catalogue = [
  'sled',
  'kantele',
  'drum kit',
  'telescope',
  'reindeer',
  'mittens',
]

const incidents = [
  'clear',
  'fog',
  'tangle',
  'forgery',
  'forged and tangled',
] as const

// The sack. One letter is smudged with gingerbread, one wishes for nothing
// in particular and one comes from a child who drummed at 5am all year.
// On a bad night, somebody in the workshop has written a letter too.
async function* sack(forged: boolean) {
  const letters = [
    { id: 'L1', child: 'Aino', toy: 'sled', village: 'Inari' },
    '{"id":"L2","child":"Eero","toy":🍪',
    { id: 'L3', child: 'Venla', toy: 'kantele', village: 'Sodankylä' },
    { id: 'L4', child: 'Onni', toy: '', village: 'Kittilä' },
    { id: 'L5', child: 'Ilmari', toy: 'drum kit', village: 'Utsjoki' },
    { id: 'L6', child: 'Kerttu', toy: 'telescope', village: 'Enontekiö' },
    ...(forged
      ? [{ id: 'L7', child: 'Elf #42', toy: 'a week off', village: 'here' }]
      : []),
    { id: 'L8', child: 'Lumi', toy: 'reindeer', village: 'Savukoski' },
    { id: 'L9', child: 'Tuomas', toy: 'mittens', village: 'Salla' },
  ]
  for (const letter of letters)
    yield Buffer.from(
      `${typeof letter === 'string' ? letter : JSON.stringify(letter)}\n`,
    )
}

const letterSchema = z.object({
  id: z.string(),
  child: z.string(),
  toy: z.string().min(1, 'WishTooVague'),
  village: z.string(),
})

type Place = 'stock' | 'bench' | 'shelf' | 'sleigh'
type Gift = z.output<typeof letterSchema> & { route: string }

// How an elf holds a toy while the glue dries.
type Grip = 'bare hands' | 'acquire'

function night(grip: Grip) {
  return async ({ signal, choose, sleep, now }: Controls) => {
    const incident = await choose(...incidents)
    const forged = incident === 'forgery' || incident === 'forged and tangled'
    const tangled = incident === 'tangle' || incident === 'forged and tangled'

    const where = new Map<string, Place>(catalogue.map((t) => [t, 'stock']))
    const move = (toy: string, from: Place, to: Place) => {
      assert.equal(where.get(toy), from, `${toy} should be in ${from}`)
      where.set(toy, to)
    }

    const log: string[] = []
    const say = (line: string) => log.push(`${now()}ms ${line}`)
    const harnessed = new Set<string>()
    const book = { opened: 0, closed: 0, stamps: 0 }
    const filed = {
      sleigh: [] as Gift[],
      smudged: 0,
      vague: 0,
      coal: [] as string[],
      sticky: [] as string[],
      missing: [] as string[],
      unmakeable: [] as string[],
    }
    let flying = false

    // There is one Book. Opening it twice causes a paradox, so the sleigh
    // and the archive desk share a single opening.
    const theBook = resource(
      () => {
        book.opened++
        say('open the Book')
        return { naughty: new Set(['Ilmari']) }
      },
      () => {
        book.closed++
        say('close the Book')
      },
    ).shared()

    // A harnessed team is a live resource. Rudolph's team also needs his nose
    // lit, so a monitor runs beside the harness for as long as the team is
    // out. In fog the nose dims before the last buckle is done.
    function team(name: string, buckles: number, nose: boolean) {
      return resource(async function* () {
        if (nose)
          yield* spawn(async (watch) => {
            await sleep(incident === 'fog' ? tick : noseLight, watch)
            if (watch.aborted) return right(undefined)
            say(`${name}'s nose dims`)
            return left({ _tag: 'NoseDimmed' as const })
          })
        return yield* acquire(
          async (s) => {
            say(`harness ${name}`)
            harnessed.add(name)
            await sleep(Temporal.Duration.from({ milliseconds: buckles }), s)
            return name
          },
          {
            release: async (name: string) => {
              await sleep(tick)
              harnessed.delete(name)
              say(`unharness ${name}`)
              return tangled && flying
                ? left({ _tag: 'TangledReins' as const, team: name })
                : right(undefined)
            },
          },
        )
      })
    }

    // Keep the first team that is ready, monitor included. Drain the other.
    const sleighDesk = resource(function* () {
      const nice = yield* theBook
      const harness = yield* resource.first([
        team('Rudolph', 2, true),
        team('Comet', 3, false),
      ])
      return { nice, harness }
    })
    const archiveDesk = resource(function* () {
      const nice = yield* theBook
      return { nice }
    })

    // Two ways to find a chimney. Any route will do, so take the first.
    const snowGlobe = async (s: AbortSignal) => {
      await sleep(tick, s)
      const sky = await choose('clear', 'cloudy')
      if (sky === 'cloudy') say('the globe clouds over')
      return sky === 'clear' ? right('snow globe') : left({ _tag: 'Cloudy' })
    }
    const atlas = async (s: AbortSignal) => {
      await sleep(atlasTime, s)
      return right('atlas')
    }

    const result = await scoped(signal, async function* (northPole) {
      const { sleigh, archive } = yield* resource({
        sleigh: sleighDesk,
        archive: archiveDesk,
      })
      flying = true
      say(`${sleigh.harness} waits at the door`)

      function take(toy: string) {
        if (where.get(toy) !== 'stock')
          return left({ _tag: 'OutOfStock' as const, toy })
        move(toy, 'stock', 'bench')
        return right({ name: toy, wrapped: false })
      }

      // The elf delegates the same step either way. Only the careful
      // version gives the attempt responsibility for an unfinished toy.
      function pick(name: string) {
        if (grip === 'bare hands') return take(name)
        return acquire(
          () => take(name),
          (toy) => {
            move(name, 'bench', toy.wrapped ? 'shelf' : 'stock')
            if (!toy.wrapped) say(`put the ${name} back in stock`)
          },
        )
      }

      // One elf, one letter.
      // A row is whatever the sack produced, smudges included.
      async function* elf<E = never>(
        row: Either<E, unknown>,
        bench: ScopeSignal,
      ) {
        const letter = yield* parse(letterSchema, yield* row)
        yield* ensure(!sleigh.nice.naughty.has(letter.child), () => ({
          _tag: 'CoalReview',
          child: letter.child,
        }))
        yield* ensure(where.has(letter.toy), () => ({
          _tag: 'NotInCatalogue',
          toy: letter.toy,
        }))
        const route = yield* bench.forkFirst([snowGlobe, atlas])

        // Glue is safe to try twice. Each attempt gets a fresh bench.
        return yield* retry(
          { signal: bench, attempts: 2, on: ['GlueWet'], backoffMs: tick },
          async function* (attempt) {
            const toy = yield* pick(letter.toy)
            await sleep(glueTime, attempt)
            attempt.throwIfAborted()
            if ((await choose('dry', 'wet')) === 'wet') {
              say(`wet glue on the ${toy.name}`)
              // Every elf knows to put the toy back when the glue is wet.
              if (grip === 'bare hands') move(toy.name, 'bench', 'stock')
              return yield* left({ _tag: 'GlueWet' as const, toy: toy.name })
            }
            toy.wrapped = true
            if (grip === 'bare hands') move(toy.name, 'bench', 'shelf')
            say(`wrap ${toy.name} for ${letter.child}`)
            const gift: Gift = { ...letter, route }
            return gift
          },
        )
      }

      // Harnessing has already used part of the night.
      const current = opening.add({ milliseconds: now() })
      const shift = deadline(
        { signal: northPole, ms: current.until(midnight) },
        async function* (workshop) {
          return yield* workshop.broadcast(
            (mailroom) =>
              ndjson(sack(forged), {
                signal: mailroom,
                fatal: true,
                maxLineBytes: 256,
              }),
            {
              // The archivist is slow and reads every letter, even the smudged
              // ones. The workshop can only get two letters ahead of him.
              async *archive(rows, clerk) {
                for await (const row of rows) {
                  await sleep(tick, clerk)
                  clerk.throwIfAborted()
                  book.stamps++
                  const from = row._tag === 'Right' ? row.value : undefined
                  if (
                    typeof from === 'object' &&
                    from !== null &&
                    'child' in from &&
                    String(from.child).startsWith('Elf')
                  ) {
                    say(
                      `the archivist finds a letter from ${String(from.child)}`,
                    )
                    return yield* left({ _tag: 'Forgery' as const })
                  }
                }
                return archive.nice.naughty.size
              },

              // Gifts are loaded as they are handed over, in whatever order
              // the elves finish. Refusals are filed. Anything else stops the
              // night.
              async *workshop(rows, foreman) {
                for await (const { result } of foreman.forkEach(
                  rows,
                  { concurrency: 3 },
                  elf,
                )) {
                  const handed = yield* recover(result, {
                    ParseError: () => right({ bin: 'smudged' as const }),
                    InvalidInput: () => right({ bin: 'vague' as const }),
                    CoalReview: ({ child }) =>
                      right({ bin: 'coal' as const, child }),
                    NotInCatalogue: ({ toy }) =>
                      right({ bin: 'unmakeable' as const, toy }),
                    OutOfStock: ({ toy }) =>
                      right({ bin: 'missing' as const, toy }),
                    GlueWet: ({ toy }) =>
                      right({ bin: 'sticky' as const, toy }),
                  })
                  if (!('bin' in handed)) {
                    move(handed.toy, 'shelf', 'sleigh')
                    filed.sleigh.push(handed)
                  } else if (handed.bin === 'smudged') filed.smudged++
                  else if (handed.bin === 'vague') filed.vague++
                  else if (handed.bin === 'coal') filed.coal.push(handed.child)
                  else filed[handed.bin].push(handed.toy)
                }
                return filed.sleigh.length
              },
            },
            { maxLag: 2 },
          )
        },
      )

      // Midnight is not a failure. The sleigh simply leaves.
      yield* recover(shift, {
        Timeout: () => {
          say('midnight')
          return right(undefined)
        },
      })
      say(`the sleigh leaves with ${filed.sleigh.length} gifts`)
      return filed.sleigh.map((g) => `${g.toy} for ${g.child} (${g.route})`)
    })

    return { incident, result, where, harnessed, book, filed, log }
  }
}

type Night = Awaited<ReturnType<ReturnType<typeof night>>>

// The First Law and its corollaries.
function firstLaw({ where, harnessed, book, filed }: Night) {
  const on = (place: Place) =>
    [...where].filter(([, p]) => p === place).map(([toy]) => toy)
  if (on('bench').length)
    return left({ _tag: 'GluedToBench' as const, toys: on('bench') })
  if (filed.sleigh.length !== on('sleigh').length)
    return left({ _tag: 'PhantomGift' as const })
  if (new Set(filed.sleigh.map((g) => g.child)).size !== filed.sleigh.length)
    return left({ _tag: 'TwoStockings' as const })
  if (filed.sleigh.some((g) => g.child === 'Ilmari'))
    return left({ _tag: 'DrumKitDelivered' as const })
  if (harnessed.size) return left({ _tag: 'ReindeerLeftOut' as const })
  if (book.opened !== 1 || book.closed !== 1)
    return left({ _tag: 'Paradox' as const, ...book })
  return right(undefined)
}

// A forged letter can arrive on the same night as a cloudy globe and wet glue.
const sample = { maxRuns: 300, limit: 4_000 }

// Bare hands first.
const careless = night('bare hands')
const report = await checkSchedules(careless, firstLaw, {
  ...sample,
  seed: 1225,
  shrink: true,
  maxContrasts: 8,
})
assert.equal(report._tag, 'Left')
assert.equal(report.error._tag, 'Violation')
const broken = report.error
assert.equal(broken.error._tag, 'GluedToBench')
console.log(
  `Night ${broken.runs}, ${broken.outcome.incident} skies, bare hands: ` +
    `${broken.error.toys.join(', ')} left on a bench.`,
)

// The glue and midnight tie. What if the glue dries first?
const passing = broken.contrast?.passing
assert.ok(passing)
const bell = broken.replay.decisions[passing.index]!
const glue = passing.replay.decisions[passing.index]!
assert.match(bell.selected, /^deadline timer#\d+ at 11ms$/)
assert.match(glue.selected, /^sleep timer#\d+ at 11ms$/)
const justInTime = await schedule(careless, { replay: passing, trace: true })
assert.equal(justInTime._tag, 'Right')
assert.deepEqual(justInTime.value.snapshot?.pending, [])
assert.deepEqual(justInTime.value.outcome, passing.outcome)
assert.equal(firstLaw(passing.outcome)._tag, 'Right')
assert.equal(broken.outcome.where.get('mittens'), 'bench')
assert.equal(passing.outcome.where.get('mittens'), 'sleigh')
console.log('  11ms, same mittens. Midnight first: bench. Glue first: sleigh.')

// Same letters, same weather, same wet glue. Only the grip changes.
const careful = night('acquire')
for (const scenario of [careless, careful]) {
  const run = await schedule(scenario, { replay: broken, trace: true })
  assert.equal(run._tag, 'Right')
  const { outcome, snapshot, timeline } = run.value
  assert.deepEqual(snapshot?.pending, [])
  assert.equal(firstLaw(outcome)._tag, scenario === careless ? 'Left' : 'Right')
  console.log(`  ${scenario === careless ? 'bare hands' : 'acquire'}:`)
  console.log(`    ${outcome.log.slice(-6).join(' → ')}`)
  if (scenario === careful && process.argv[2] === 'trace') console.log(timeline)
}

// Mrs. Claus accepts exactly the failures a night can report, and reads them
// with a handler for each. Tangled reins can be the whole story or a footnote.
const nightReport = exitSchema({
  value: z.array(z.string()),
  error: z.object({ _tag: z.literal('Forgery') }),
  release: z.object({ _tag: z.literal('TangledReins'), team: z.string() }),
})
const notes = new Set<string>()

// Every kind of night with the repaired grip. Each night is replayed and its
// result travels to Rovaniemi as JSON for Mrs. Claus to read in the morning.
const seen = new Map<string, number>()
let midnights = 0
let atlasRoutes = 0
let combined = 0
const checked = await checkSchedules(
  careful,
  async (outcome, replay) => {
    const again = await schedule(careful, {
      replay,
      trace: true,
    })
    assert.equal(again._tag, 'Right')
    assert.deepEqual(again.value.snapshot?.pending, [])
    assert.deepEqual(again.value.outcome.log, outcome.log)

    const { incident, result, log, filed } = outcome
    if (
      incident !== 'clear' &&
      log.some((l) => l.endsWith('the globe clouds over')) &&
      log.some((l) => l.includes('wet glue'))
    )
      combined++
    const wire = JSON.parse(JSON.stringify(result))
    const morning = await parse(nightReport, wire)
    assert.equal(morning._tag, 'Right')
    assert.deepEqual(JSON.parse(JSON.stringify(morning.value)), wire)
    notes.add(
      match(morning.value, {
        Right: (gifts) =>
          `${gifts.length} ${gifts.length === 1 ? 'gift' : 'gifts'} went out`,
        Forgery: () => 'Have a word with Elf #42',
        TangledReins: ({ team }) => `Untangle ${team}'s reins`,
        Suppressed: ({ error, suppressed }) =>
          `${error._tag}, then ${suppressed.map((s) => s._tag).join(', ')}`,
        Aborted: () => 'The night was called off',
        Rejected: () => 'Something nobody planned for',
      }),
    )

    let tag: string = result._tag
    if (result._tag === 'Left') {
      const { error } = result
      tag = error._tag
      if (error._tag === 'Suppressed') {
        const later = error.suppressed.map((s) => s._tag).join(', ')
        tag = `Suppressed(${error.error._tag} + ${later})`
      }
    }
    const line = `${incident.padEnd(18)} → ${tag}`
    seen.set(line, (seen.get(line) ?? 0) + 1)
    if (log.some((l) => l.endsWith('midnight'))) midnights++
    if (filed.sleigh.some((g) => g.route === 'atlas')) atlasRoutes++

    const door = log.find((l) => l.endsWith('waits at the door'))
    assert.ok(door?.includes(incident === 'fog' ? 'Comet' : 'Rudolph'))
    if (incident === 'clear' || incident === 'fog')
      assert.equal(result._tag, 'Right')
    return firstLaw(outcome)
  },
  { ...sample, seed: 2512 },
)
assert.equal(checked._tag, 'Right')
assert.equal(seen.size, incidents.length)
assert.ok(midnights > 0 && atlasRoutes > 0 && combined > 0)
console.log(`${combined} incidents with both a cloudy globe and wet glue.`)

for (const [line, runs] of [...seen].sort(([a], [b]) => a.localeCompare(b)))
  console.log(`${line}  ×${runs}`)
console.log(`Mrs. Claus, on the 25th: ${[...notes].sort().join(' · ')}`)
console.log(
  `${checked.value.runs} Christmas Eves, ${midnights} cut short at midnight. ` +
    'Every toy accounted for on the 25th.',
)
