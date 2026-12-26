import { expect, expectTypeOf, it } from 'vitest'

import { compare } from './differential.test-helper.ts'
import { left, right, type Either } from './index.ts'
import { checkSchedules, schedule, type Controls } from './testing.ts'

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
  [live, reordered, crossed, 8],
] as const)(
  'compares the two desk refactors with %s answers',
  async (fixture, agrees, differs, runs) => {
    function check(candidate: typeof original) {
      return checkSchedules(fixture(original), (before, replay) =>
        compare(before, replay, fixture(candidate)),
      )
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
  const broad = await checkSchedules(
    before,
    (outcome, replay) => compare(outcome, replay, after),
    options,
  )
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
