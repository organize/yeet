import { expect, expectTypeOf, it } from 'vitest'

import { left, type Left } from './either.ts'
import { schedule, type Controls } from './schedule.test-helper.ts'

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
