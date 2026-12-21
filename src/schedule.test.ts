import { expect, expectTypeOf, it } from 'vitest'

import { right, left, type Left } from './either.ts'
import { checkSchedules, schedule, type Controls } from './testing.ts'

async function repeated({ gate }: Controls) {
  await Promise.all([gate('read'), gate('read')])
  return left({ _tag: 'Missing' })
}

it('keeps domain failures as outcomes and distinguishes repeated gates', async () => {
  const result = await schedule(repeated)
  if (result._tag === 'Left') throw new Error(JSON.stringify(result.error))
  expectTypeOf(result.value.outcome).toEqualTypeOf<
    Left<{ readonly _tag: 'Missing' }>
  >()
  expect(result.value.outcome).toEqual(left({ _tag: 'Missing' }))
  expect(result.value.decisions).toEqual([
    { enabled: ['read#1', 'read#2'], selected: 'read#1' },
    { enabled: ['read#2'], selected: 'read#2' },
  ])
})

it('rejects a changed enabled set, a missing choice and truncated or trailing replays', async () => {
  const first = { enabled: ['read#1', 'read#2'], selected: 'read#1' }
  const second = { enabled: ['read#2'], selected: 'read#2' }
  for (const decisions of [
    [first, { ...second, enabled: ['read#2', 'extra#1'] }],
    [first, { ...second, selected: 'read#3' }],
    [first],
    [first, second, second],
  ]) {
    const index = decisions.length === 3 ? 2 : 1
    expect(await schedule(repeated, { replay: { decisions } })).toEqual(
      left({
        _tag: 'Diverged',
        index,
        expected: decisions[index],
        enabled: index === 2 ? [] : ['read#2'],
      }),
    )
  }
})

it('bounds a run and identifies an unobservable wait', async () => {
  expect(await schedule(repeated, { limit: 1 })).toMatchObject({
    _tag: 'Left',
    error: { _tag: 'Limit', index: 1 },
  })
  expect(await schedule(async () => new Promise<void>(() => {}))).toMatchObject(
    {
      _tag: 'Left',
      error: { _tag: 'Blocked', index: 0 },
    },
  )
})

it('stops at a typed violation and replays its exact choices after JSON', async () => {
  const report = await checkSchedules(repeated, (outcome, { decisions }) => {
    expect(outcome).toEqual(left({ _tag: 'Missing' }))
    const first = decisions[0]!.selected
    return first === 'read#2'
      ? left({ _tag: 'Reordered', first })
      : right(undefined)
  })
  if (report._tag !== 'Left' || report.error._tag !== 'Violation')
    throw new Error('Expected the second schedule to violate the invariant')
  const { error, outcome, replay, runs } = report.error
  expectTypeOf(error).toEqualTypeOf<{
    readonly _tag: 'Reordered'
    readonly first: 'read#2'
  }>()
  expectTypeOf(outcome).toEqualTypeOf<Left<{ readonly _tag: 'Missing' }>>()
  expect(error).toEqual({ _tag: 'Reordered', first: 'read#2' })
  expect(runs).toBe(2)
  expect(Object.keys(replay)).toEqual(['decisions'])
  const rerun = await schedule(repeated, {
    replay: JSON.parse(JSON.stringify(replay)),
    trace: true,
  })
  expect(rerun).toMatchObject({
    _tag: 'Right',
    value: { outcome, decisions: replay.decisions },
  })
  if (rerun._tag === 'Right')
    expect(rerun.value.timeline).toContain('choose read#2')
})

it('counts exhaustive runs and refuses to pass partial searches', async () => {
  const ok = () => right(undefined)
  expect(await checkSchedules(repeated, ok, { maxRuns: 2, limit: 2 })).toEqual(
    right({ runs: 2 }),
  )
  expect(await checkSchedules(repeated, ok, { maxRuns: 1 })).toEqual(
    left({ _tag: 'Limit', runs: 1 }),
  )
  expect(await checkSchedules(repeated, ok, { limit: 1 })).toMatchObject({
    _tag: 'Left',
    error: { _tag: 'Limit', index: 1 },
  })
  for (const n of [0, -1, 1.5, Infinity, Number.NaN]) {
    for (const options of [{ limit: n }, { maxRuns: n }]) {
      expect(await checkSchedules(repeated, ok, options)).toMatchObject({
        _tag: 'Left',
        error: { _tag: 'Rejected', cause: expect.any(RangeError) },
      })
    }
  }
})

it('validates enabled sets when revisiting a search prefix', async () => {
  let calls = 0
  const report = await checkSchedules(
    async ({ gate }) => {
      await Promise.all([gate('a'), gate(calls++ ? 'c' : 'b')])
    },
    () => right(undefined),
  )
  expect(report).toEqual(
    left({
      _tag: 'Diverged',
      index: 0,
      expected: { enabled: ['a#1', 'b#1'], selected: 'b#1' },
      enabled: ['a#1', 'c#1'],
    }),
  )
})

it('reports scenario and invariant defects and drains pending gates on failure', async () => {
  const cause = new Error('broken')
  const failure = left({ _tag: 'Rejected', cause })
  let drained = false
  expect(
    await schedule(async ({ gate, signal }) => {
      void gate('pending').then(() => {
        drained = signal.aborted
      })
      throw cause
    }),
  ).toEqual(failure)
  expect(drained).toBe(true)
  expect(
    await checkSchedules(repeated, () => {
      throw cause
    }),
  ).toEqual(failure)
  expect(
    await checkSchedules(repeated, async () => {
      throw cause
    }),
  ).toEqual(failure)
  expect(
    await checkSchedules(
      async () => {
        throw cause
      },
      () => right(undefined),
    ),
  ).toEqual(failure)
  expect(
    await checkSchedules(
      async () => 42,
      () => right(undefined),
    ),
  ).toEqual(right({ runs: 1 }))
})

it('rejects malformed replay input and checks that forget to return an Either', async () => {
  const malformed = await schedule(repeated, {
    // @ts-expect-error a replay must include decisions
    replay: {},
  })
  expect(malformed).toMatchObject({
    _tag: 'Left',
    error: { _tag: 'Rejected', cause: expect.any(TypeError) },
  })
  // @ts-expect-error a predicate must return an Either
  const report = await checkSchedules(repeated, () => true)
  expect(report).toMatchObject({
    _tag: 'Left',
    error: { _tag: 'Rejected', cause: expect.any(TypeError) },
  })
})

it('shrinks inputs and decisions without crossing invariant tags', async () => {
  const report = await checkSchedules(
    async ({ gate }, size) => {
      expectTypeOf(size).toEqualTypeOf<number>()
      await Promise.all([gate('a'), gate('b')])
      return size + 1
    },
    (count, _, size) => {
      expectTypeOf(count).toEqualTypeOf<number>()
      expect(count).toBe(size + 1)
      return count === 1
        ? left({ _tag: 'Empty' })
        : left({ _tag: 'Leak', count })
    },
    {
      seed: 41,
      generate: () => 3,
      smaller: (n) => (n > 0 ? [n - 1] : []),
      shrink: true,
    },
  )
  if (report._tag !== 'Left' || report.error._tag !== 'Violation')
    throw new Error('Expected leak')
  const incident = report.error
  expect(incident.original).toMatchObject({
    input: 3,
    outcome: 4,
    error: { _tag: 'Leak', count: 4 },
  })
  expect(incident.original?.replay.decisions[0]?.selected).toBe('b#1')
  expect(incident).toMatchObject({
    input: 1,
    outcome: 2,
    error: { _tag: 'Leak', count: 2 },
    shrinkLimitReached: false,
  })
  expect(incident.replay.decisions[0]?.selected).toBe('a#1')
})

it('bounds a cyclic shrinker and distinguishes sampling from exhaustion', async () => {
  const result = await checkSchedules(
    async (_, n) => n,
    (n) => left(n),
    {
      seed: 1,
      generate: () => 5,
      smaller: (n) => [n],
      maxShrinks: 3,
      shrink: true,
    },
  )
  expect(result).toMatchObject({
    error: {
      _tag: 'Violation',
      error: 5,
      shrinkLimitReached: true,
      shrinkRuns: 3,
    },
  })
  expect(
    await checkSchedules(repeated, () => right(undefined), {
      seed: 0,
      maxRuns: 1,
    }),
  ).toEqual(right({ seed: 0, runs: 1 }))
  for (const options of [{ seed: Number.NaN }, { maxShrinks: 0 }])
    expect(
      await checkSchedules(repeated, () => right(undefined), options),
    ).toMatchObject({ error: { _tag: 'Rejected' } })
})

it('can shrink decisions alone and retains the original error payload', async () => {
  const report = await checkSchedules(
    repeated,
    (_, s) => left(s.decisions[0]!.selected),
    { seed: 41, shrink: true },
  )
  expect(report).toMatchObject({
    error: {
      _tag: 'Violation',
      error: 'read#2',
      shrinkRuns: 1,
      original: { error: 'read#2' },
    },
  })
  const reduced = await checkSchedules(repeated, () => left('same'), {
    seed: 41,
    shrink: true,
  })
  expect(reduced).toMatchObject({
    error: { _tag: 'Violation', error: 'same', shrinkRuns: 1 },
  })
  if (reduced._tag === 'Left' && reduced.error._tag === 'Violation')
    expect(reduced.error.replay.decisions[0]?.selected).toBe('read#1')
})

it('retains the violation when a smaller input exceeds the decision limit', async () => {
  const report = await checkSchedules(
    async ({ gate }, input) => {
      if (!input) await gate('extra')
      await gate('finish')
    },
    () => left('leak'),
    {
      seed: 1,
      generate: () => 1,
      smaller: () => [0],
      limit: 1,
      shrink: true,
    },
  )
  expect(report).toMatchObject({
    error: { _tag: 'Violation', input: 1, error: 'leak', shrinkRuns: 1 },
  })
})

it('tries every single deviation before pairs even with a long irrelevant suffix', async () => {
  const scenario = async ({ choose }: Controls) =>
    Promise.all(Array.from({ length: 12 }, () => choose(false, true)))
  for (const [indices, runs] of [
    [[0], 2],
    [[11], 13],
    [[0, 1], 14],
    [[10, 11], 79],
  ] as const) {
    const report = await checkSchedules(
      scenario,
      (flags) =>
        indices.every((i) => flags[i]) ? left('hit') : right(undefined),
      { maxRuns: runs },
    )
    expect(report).toMatchObject({
      error: { _tag: 'Violation', runs, error: 'hit' },
    })
  }
})

it('visits each conditional path once, including new branches and early exits', async () => {
  const seen: string[] = []
  const result = await checkSchedules(
    async ({ choose }) => {
      const mode = await choose('read', 'stop', 'write')
      if (mode === 'stop') return mode
      if (mode === 'read') return mode + (await choose(1, 2))
      return mode + (await choose('A', 'B')) + (await choose(1, 2))
    },
    (value) => right(seen.push(value)),
    { maxRuns: 7 },
  )
  expect(result).toEqual(right({ runs: 7 }))
  expect(seen).toEqual([
    'read1',
    'stop',
    'writeA1',
    'read2',
    'writeB1',
    'writeA2',
    'writeB2',
  ])
})
