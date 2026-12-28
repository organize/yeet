import { expect, expectTypeOf, it } from 'vitest'

import { left, right } from './either.ts'
import {
  checkSchedules,
  compareSchedules,
  formatFailure,
  schedule,
  type Controls,
} from './testing.ts'

it('shows the changed field and where a passing run branched without running either program again', async () => {
  let runs = 0
  function desk(repeat: boolean) {
    return async ({ choose, gate }: Controls) => {
      runs++
      await gate('charge')
      const lost = await choose.at('bank', { ready: false, lost: true })
      return {
        charges: lost && repeat ? [70, 70] : [70],
        private: 'do not print',
      }
    }
  }
  const report = await compareSchedules(desk(false), desk(true), {
    maxContrasts: 1,
  })
  expect(report._tag).toBe('Left')
  if (report._tag !== 'Left') return
  const output = formatFailure(report.error)
  expectTypeOf(output).toEqualTypeOf<string>()
  expect(output).toBe(`Changed:charges · index 1
  reference  [ 70 ]
  candidate  [ 70, 70 ]

Decision 2
  shared     charge#1
  failing    choice@"bank"#1["lost"]
  passing    choice@"bank"#1["ready"]

run 2 · 2 decisions · 1 contrast`)
  expect(runs).toBe(6)
  expect(formatFailure(JSON.parse(JSON.stringify(report.error)))).toBe(output)
})

it('distinguishes replay drift from changed observations', async () => {
  const report = await compareSchedules(
    async ({ gate }) => {
      await gate('print')
      return {}
    },
    async ({ gate }) => {
      await Promise.all([gate('print'), gate('file')])
      return {}
    },
  )
  expect(report._tag).toBe('Left')
  if (report._tag !== 'Left') return
  const output = formatFailure(report.error)
  expect(output).toContain(`Diverged · decision 1
  expected   [ 'print#1' ]
  enabled    [ 'file#1', 'print#1' ]
  selected   print#1`)
  expect(output).not.toContain('Changed:')
})

it('keeps the first changed event visible at the end of long logs', async () => {
  const prefix = Array.from({ length: 100 }, () => 'unrelated')
  const result = await compareSchedules(
    async () => ({ events: prefix }),
    async () => ({ events: [...prefix, 'duplicate'] }),
  )
  expect(result._tag).toBe('Left')
  if (result._tag !== 'Left') return
  const output = formatFailure(result.error)
  expect(output).toContain(`Changed:events · index 100
  reference  <end of log>
  candidate  'duplicate'`)
  expect(output).not.toContain('unrelated')
})

it('distinguishes an absent property from undefined', async () => {
  const report = await compareSchedules(
    async () => ({}),
    async () => ({ fee: undefined }),
  )
  expect(report._tag).toBe('Left')
  if (report._tag === 'Left')
    expect(formatFailure(report.error)).toContain(
      'reference  <missing>\n  candidate  undefined',
    )
})

it('preserves the original failure when shrinking and contrast searches hit a limit', async () => {
  const report = await checkSchedules(
    async ({ choose }, input) => {
      await choose(1, 2, 3)
      return input
    },
    () =>
      left({
        _tag: 'Overdrawn',
        get secret() {
          throw new Error('do not read')
        },
      }),
    {
      generate: () => 3,
      smaller: (n) => [n - 1],
      seed: 12,
      shrink: true,
      maxShrinks: 1,
      maxContrasts: 1,
    },
  )
  expect(report._tag).toBe('Left')
  if (report._tag !== 'Left') return
  const output = formatFailure(report.error)
  expect(output).toContain('Overdrawn')
  expect(output).toContain('seed 12')
  expect(output).toContain('1 shrink trial (limit reached)')
  expect(output).toContain('Contrast limit reached')
  expect(output).not.toContain('secret')
})

it('explains scheduler stops before a violation exists', async () => {
  const report = await checkSchedules(
    async ({ choose }) => choose(1, 2),
    () => right(undefined),
    { maxRuns: 1 },
  )
  expect(report._tag).toBe('Left')
  if (report._tag === 'Left')
    expect(formatFailure(report.error)).toBe(
      'Limit · search stopped after 1 run',
    )
  const run = await schedule(
    async ({ gate }) => {
      await gate('read')
      await gate('write')
    },
    { limit: 1 },
  )
  expect(run._tag).toBe('Left')
  if (run._tag === 'Left')
    expect(formatFailure(run.error)).toBe('Limit · stopped before decision 2')
  expect(
    formatFailure({
      _tag: 'Blocked',
      index: 0,
      expected: undefined,
      enabled: [],
    }),
  ).toContain('Blocked')
  expect(
    formatFailure({ _tag: 'Rejected', cause: new Error('bad\nlabel') }),
  ).toBe('Rejected · bad\\u000alabel')
})
