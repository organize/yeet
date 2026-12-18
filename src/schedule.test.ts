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
