import { expect, expectTypeOf, it } from 'vitest'

import { left, right, scoped, type Either, type Exit } from './index.ts'
import {
  checkSchedules,
  compareSchedules,
  schedule,
  type Controls,
} from './testing.ts'

// Two desks check their printers. West now starts first. In the faulty
// refactor the clerk forgot to put the two answers back in desk order.
type Desk = 'east' | 'west'
type Read = (desk: Desk) => Promise<Either<'Jam', number>>

async function original(read: Read) {
  const [east, west] = await Promise.all([read('east'), read('west')])
  return { east, west }
}

async function reordered(read: Read) {
  const [west, east] = await Promise.all([read('west'), read('east')])
  return { east, west }
}

async function crossed(read: Read) {
  const [east, west] = await Promise.all([read('west'), read('east')])
  return { east, west }
}

// Keep the alternatives in one place. A replay only records their positions.
function status(choose: Controls['choose']) {
  return choose(right(1), left('Jam'))
}

function anonymous(program: typeof original) {
  return async ({ choose }: Controls) => program(() => status(choose))
}

function named(program: typeof original) {
  return async ({ choose }: Controls) =>
    program((desk) => choose.at(desk, { ready: right(1), jammed: left('Jam') }))
}

function fixed(program: typeof original) {
  return async ({ choose }: Controls) => {
    const printers = { east: status(choose), west: status(choose) }
    return program((desk) => printers[desk])
  }
}

function live(program: typeof original) {
  return async ({ gate, choose }: Controls) =>
    program(async (desk) => {
      await gate(desk)
      return status(choose)
    })
}

// The crossed wire cancels out the changed request order for anonymous
// answers. Every replay agrees, while the correct program appears faulty.
it.each([
  // fixture, agreeing program, differing program, complete paths
  [anonymous, crossed, reordered, 4],
  [fixed, reordered, crossed, 4],
  [named, reordered, crossed, 4],
  [live, reordered, crossed, 8],
] as const)(
  'compares the two desk refactors with %s answers',
  async (fixture, agrees, differs, runs) => {
    function check(candidate: typeof original) {
      return compareSchedules(fixture(original), fixture(candidate))
    }
    expect(await check(agrees)).toEqual(right({ runs }))
    expect(await check(differs)).toMatchObject({
      error: {
        _tag: 'Violation',
        outcome: { east: left('Jam'), west: right(1) },
        error: {
          _tag: 'Changed:east',
          actual: { east: right(1), west: left('Jam') },
        },
      },
    })
  },
)

it('keeps a missed jam from shrinking into a false alarm', async () => {
  const before = live(original)
  const after = live(crossed)
  const options = { seed: 2, maxRuns: 1, shrink: true, maxContrasts: 4 }
  const broad = await compareSchedules(before, after, options)
  if (broad._tag !== 'Left' || broad.error._tag !== 'Violation')
    throw new Error('Expected the programs to disagree')
  // Both are Changed:east. Dropping "west first" moves the second
  // answer (the jam) from the east printer to the west printer.
  expect(broad.error.original?.outcome.east).toEqual(left('Jam'))
  expect(broad.error.outcome.east).toEqual(right(1))

  const report = await checkSchedules(
    before,
    async (expected, replay) => {
      const run = await schedule(after, { replay })
      if (run._tag === 'Left') return run
      const actual = run.value.outcome
      if (expected.east._tag === actual.east._tag) return right(undefined)
      return expected.east._tag === 'Left'
        ? left({ _tag: 'MissedJam', actual })
        : left({ _tag: 'FalseAlarm', actual })
    },
    options,
  )
  if (report._tag !== 'Left' || report.error._tag !== 'Violation')
    throw new Error('Expected the jam to reach the wrong desk')
  const { replay, error, outcome, contrast } = report.error
  expect(replay.decisions.map((d) => d.selected)).toEqual([
    'west#1',
    'choice#1[0]',
    'east#1',
    'choice#2[1]',
  ])
  expect(contrast?.passing).toBeDefined()
  if (error._tag !== 'MissedJam') throw new Error(JSON.stringify(error))
  expectTypeOf(error.actual).toEqualTypeOf<typeof outcome>()
  expect(outcome).toEqual({ east: left('Jam'), west: right(1) })
  expect(error.actual).toEqual({ east: right(1), west: left('Jam') })
})

it('a named gate identifies the request but cannot identify its alternatives', async () => {
  const before = await schedule(async ({ gate, choose }) => {
    await gate('east')
    return choose('ready', 'jam')
  })
  if (before._tag === 'Left') throw new Error('Expected a printer status')
  const after = await schedule(
    async ({ gate, choose }) => {
      await gate('east')
      return choose('jam', 'ready')
    },
    { replay: before.value },
  )
  expect(before.value.outcome).toBe('ready')
  expect(after).toEqual(right({ ...before.value, outcome: 'jam' }))
})

it('replays a named answer after both requests and non-default keys move', async () => {
  const snapshot = { ready: 1, offline: 2, jammed: 3 }
  const changed = { ready: 1, jammed: 3, offline: 2 }
  const desks = ['east#2', 'west["#1"]', 'choice#1[0]']
  const seen = new Set<string>()
  const run =
    (sites: string[], answers: typeof snapshot) =>
    async ({ choose }: Controls) => {
      const reads = new Map(
        sites.map((site) => [site, choose.at(site, answers)]),
      )
      return Promise.all(desks.map((site) => reads.get(site)!))
    }
  const report = await checkSchedules(
    run(desks, snapshot),
    async (before, replay) => {
      const after = await schedule(run(desks.toReversed(), changed), {
        replay: JSON.parse(JSON.stringify(replay)),
      })
      if (after._tag === 'Left') return after
      expect(after.value.outcome).toEqual(before)
      seen.add(before.join(','))
      return right(undefined)
    },
  )
  expect(report).toEqual(right({ runs: 27 }))
  expect(seen.size).toBe(27)
})

it('rejects renamed sites, changed defaults and changed menus even at the fault bound', async () => {
  const read =
    (site: string, answers: Record<string, number>) =>
    async ({ choose }: Controls) =>
      choose.at(site, answers)
  const answers = { ready: 1, jam: 0 }
  for (const maxFaults of [0, 1]) {
    const report = await checkSchedules(
      read('east', answers),
      async (_, replay) => {
        for (const candidate of [
          read('west', answers),
          read('east', { jam: 0, ready: 1 }),
          read('east', { ready: 1, busy: 0 }),
          read('east', { ready: 1 }),
          read('east', { ...answers, busy: 2 }),
        ]) {
          const result = await schedule(candidate, { replay })
          expect(result).toMatchObject({
            error: { _tag: 'Diverged', index: 0 },
          })
        }
        return right(undefined)
      },
      { maxFaults },
    )
    expect(report).toEqual(right({ runs: maxFaults + 1 }))
  }
})

it('counts fresh reads per site and shrinks to the second jam across JSON replay', async () => {
  async function print({ choose }: Controls) {
    const read = () =>
      choose.at('press', { ready: right(42), jam: left('Jam') })
    const first = read()
    const second = read()
    const inspected = await second
    const delivered = await scoped(async function* () {
      return yield* second
    })
    expectTypeOf(delivered).toEqualTypeOf<Exit<'Jam', 42>>()
    expect(delivered).toEqual(inspected)
    return [await first, inspected] as const
  }
  const report = await checkSchedules(print, ([, second]) => second, {
    seed: 5,
    maxRuns: 1,
    shrink: true,
    maxContrasts: 2,
  })
  expect(report).toMatchObject({ error: { _tag: 'Violation' } })
  if (report._tag !== 'Left' || report.error._tag !== 'Violation') return
  const { replay, contrast, original } = report.error
  expect(original?.outcome).toEqual([left('Jam'), left('Jam')])
  expect(replay.decisions.map((d) => d.selected)).toEqual([
    'choice@"press"#1["ready"]',
    'choice@"press"#2["jam"]',
  ])
  expect(contrast?.passing).toBeDefined()
  const run = await schedule(print, {
    replay: JSON.parse(JSON.stringify(replay)),
    trace: true,
  })
  expect(run).toMatchObject({
    value: {
      outcome: [right(42), left('Jam')],
      timeline: expect.stringContaining('choice@"press"#2["jam"]'),
    },
  })
})

it('captures dynamic empty answer sets and errors while reading the menu', async () => {
  const empty: Record<string, number> = {}
  expect(
    await schedule(async ({ choose }) => choose.at('empty', empty)),
  ).toMatchObject({
    error: { _tag: 'Rejected', cause: expect.any(RangeError) },
  })
  const broken = await schedule(async ({ choose }) =>
    choose.at('printer', {
      get ready(): number {
        throw new Error('jammed drawer')
      },
    }),
  )
  expect(broken).toMatchObject({
    error: { _tag: 'Rejected', cause: expect.any(Error) },
  })
})

it('separates site numbering from gates and positional choices and snapshots answers', async () => {
  const run = await schedule(async ({ choose, gate }) => {
    const answers = { ready: 'paper', jammed: 0 }
    const first = choose.at('east', answers)
    answers.ready = 'ink'
    const second = choose.at('east', answers)
    const stop = gate('east')
    const extra = choose('spare', 'empty')
    expectTypeOf(first).toEqualTypeOf<Promise<string | number>>()
    await stop
    return Promise.all([first, second, extra])
  })
  expect(run).toMatchObject({
    value: {
      outcome: ['paper', 'ink', 'spare'],
      decisions: [
        { selected: 'choice#1[0]' },
        { selected: 'choice@"east"#1["ready"]' },
        { selected: 'choice@"east"#2["ready"]' },
        { selected: 'east#1' },
      ],
    },
  })
})

it('appends fresh reads behind queued ones and drains the queue on a decision limit', async () => {
  const completed: string[] = []
  const run = await schedule(
    async ({ choose }) => {
      const read = (site: string) =>
        choose.at(site, { ready: site, jam: 'jam' })
      const last = read('west')
      const first = read('east')
      completed.push(await first)
      const spare = choose('spare', 'none')
      const next = read('attic')
      completed.push(await last, await spare, await next)
    },
    { limit: 1 },
  )
  expect(run).toMatchObject({
    error: {
      _tag: 'Limit',
      index: 1,
      enabled: ['choice@"west"#1["ready"]', 'choice@"west"#1["jam"]'],
    },
  })
  expect(completed).toEqual(['east', 'west', 'spare', 'attic'])
})
