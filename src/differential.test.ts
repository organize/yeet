import { expect, expectTypeOf, it } from 'vitest'

import { compare } from './differential.test-helper.ts'
import { acquire, left, resource, right, scoped, type Exit } from './index.ts'
import {
  checkSchedules,
  compareSchedules,
  schedule,
  type Controls,
} from './testing.ts'

// Each entrance chooses a roll. The two versions differ by one increment
// moving across one await, as in the Museum of Unique Objects.
function museum(reserve: boolean) {
  return async ({ choose, gate }: Controls) => {
    const next = { east: 1, west: 1 }
    const tickets: string[] = []
    const east = await choose('east', 'west')
    const west = await choose('east', 'west')
    async function sell(desk: string, roll: keyof typeof next) {
      await gate(`reserve ${desk}`)
      const id = next[roll]
      if (reserve) next[roll]++
      await gate(`print ${desk}`)
      if (!reserve) next[roll]++
      tickets.push(`${roll}-${id}`)
    }
    await Promise.all([sell('east', east), sell('west', west)])
    return { tickets }
  }
}

it('shrinks both desks onto the default roll while retaining the racing reservation', async () => {
  const safe = museum(true)
  const unsafe = museum(false)
  const report = await compareSchedules(safe, unsafe, {
    seed: 5,
    maxRuns: 1,
    shrink: true,
    maxContrasts: 8,
    maxFaults: 2,
  })
  if (report._tag !== 'Left' || report.error._tag !== 'Violation')
    throw new Error(JSON.stringify(report))
  const { original, outcome, error, replay, contrast } = report.error
  expect(original?.outcome.tickets).toEqual(['west-1', 'west-2'])
  expect(outcome.tickets).toEqual(['east-1', 'east-2'])
  expect(error).toEqual({
    _tag: 'Changed:tickets',
    index: 1,
    actual: { tickets: ['east-1', 'east-1'] },
  })
  expect(replay.maxFaults).toBe(2)
  expect(
    replay.decisions
      .filter((d) => d.selected !== d.enabled[0])
      .map((d) => d.selected),
  ).toEqual(['reserve west#1'])
  expect(contrast?.passing?.index).toBe(3)
  for (const program of [safe, unsafe]) {
    const run = await schedule(program, {
      replay: JSON.parse(JSON.stringify(replay)),
    })
    expect(run).toMatchObject({
      value: {
        outcome: program === safe ? outcome : { tickets: ['east-1', 'east-1'] },
      },
    })
  }
})

function ledger(path: 'direct' | 'builder' | 'shared') {
  return async ({ signal, abort, gate, choose }: Controls) => {
    const events: string[] = []
    const cancel = gate('cancel').then(() => abort('stop'))
    async function open() {
      await gate('open')
      events.push('open')
      return choose(right(42 as const), left('busy'))
    }
    const options = {
      async release(value: 42) {
        await gate('release')
        events.push(`close ${value}`)
        return choose(right(undefined), left('jam'))
      },
    }
    const leaf = resource(open, options)
    const builder = resource(function* () {
      return yield* leaf
    })
    const description = path === 'shared' ? builder.shared() : builder
    const step = path === 'direct' ? acquire(open, options) : description
    const result = await scoped(signal, async function* () {
      const id = yield* step
      events.push(`use ${id}`)
      return id
    })
    expectTypeOf(result).toEqualTypeOf<Exit<'busy', 42, 'jam'>>()
    await cancel
    return { events, result }
  }
}

it.each(['builder', 'shared'] as const)(
  'compares a traced %s to inline acquisition across cancellation and cleanup',
  async (path) => {
    const report = await checkSchedules(ledger('direct'), (outcome, replay) =>
      compare(outcome, replay, ledger(path), true),
    )
    expect(report).toEqual(right({ runs: 8 }))
  },
)

it('rejects a changed enabled set even if the selected gate still exists', async () => {
  const report = await compareSchedules(
    async ({ gate }) => {
      await gate('print')
      return { copies: 1 }
    },
    async ({ gate }) => {
      await Promise.all([gate('print'), gate('archive')])
      return { copies: 1 }
    },
  )
  expect(report).toMatchObject({
    error: {
      _tag: 'Violation',
      error: {
        _tag: 'Diverged',
        index: 0,
        expected: { selected: 'print#1' },
        enabled: ['archive#1', 'print#1'],
      },
    },
  })
})

it('keeps a changed exit distinct from another observation, replay drift and a rejected candidate', async () => {
  const tried: number[] = []
  const report = await compareSchedules(
    async ({ gate }, size) => {
      await gate('close')
      return { result: right(size), closed: true }
    },
    async ({ gate }, size) => {
      tried.push(size)
      if (size === 0) throw new Error('invalid fixture')
      await gate(size === 1 ? 'other' : 'close')
      if (size === 2) return { result: right(size), closed: false }
      return { result: left('jam'), closed: true }
    },
    {
      seed: 1,
      generate: () => 4,
      smaller: (n) => [0, 1, 2, 3].filter((i) => i < n),
      shrink: true,
    },
  )
  expect(tried).toEqual([4, 0, 1, 2, 3, 0, 1, 2])
  expect(report).toMatchObject({
    error: {
      _tag: 'Violation',
      input: 3,
      error: { _tag: 'Changed:result', actual: { result: left('jam') } },
    },
  })
})

it('preserves a strict replay and the original witness when the shrink budget runs out', async () => {
  const report = await compareSchedules(museum(true), museum(false), {
    seed: 5,
    maxRuns: 1,
    shrink: true,
    maxShrinks: 1,
  })
  expect(report).toMatchObject({
    error: {
      _tag: 'Violation',
      shrinkRuns: 1,
      shrinkLimitReached: true,
      outcome: { tickets: ['west-1', 'west-2'] },
      original: { outcome: { tickets: ['west-1', 'west-2'] } },
    },
  })
})

it('distinguishes missing fields from undefined and respects reference order', async () => {
  const report = await compareSchedules(
    async () => ({ receipt: undefined, debits: [1] }),
    async () => ({ debits: [1, 2], extra: true }),
  )
  expect(report).toMatchObject({
    error: { error: { _tag: 'Changed:receipt' } },
  })
})

it('locates an extra empty slot at the end of a log', async () => {
  const report = await compareSchedules(
    async () => ({ events: ['start'] }),
    async () => {
      const events = ['start']
      events.length++
      return { events }
    },
  )
  expect(report).toMatchObject({
    error: { error: { _tag: 'Changed:events', index: 1 } },
  })
})
