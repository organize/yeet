import * as fc from 'fast-check'
import { expect, it } from 'vitest'

import { right } from './either.ts'
import { checkProperty } from './property.test-helper.ts'
import {
  checkSchedules,
  compareSchedules,
  schedule,
  type Controls,
} from './testing.ts'

it('visits exactly the binary answers within the fault budget and replays every path', async () => {
  await checkProperty(
    'schedule-menus',
    fc.property(
      fc.array(
        fc.oneof(
          fc.string({ maxLength: 8 }),
          fc.constantFrom('', 'desk', '#1["lost"]', '__proto__'),
        ),
        { maxLength: 5 },
      ),
      fc.integer({ min: 0, max: 5 }),
      async (sites, maxFaults) => {
        // Count bits without consulting the scheduler or parsing its labels.
        const expected = new Set<number>()
        for (let mask = 0; mask < 2 ** sites.length; mask++) {
          if (mask.toString(2).split('1').length - 1 <= maxFaults)
            expected.add(mask)
        }
        async function run({ choose }: Controls) {
          const bits = await Promise.all(
            sites.map((site) => choose.at(site, { ready: 0, lost: 1 })),
          )
          return bits.reduce<number>((mask, bit) => 2 * mask + bit, 0)
        }
        const actual = new Set<number>()
        const report = await checkSchedules(
          run,
          async (mask, path) => {
            const replay = await schedule(run, {
              replay: JSON.parse(JSON.stringify(path)),
            })
            expect(replay).toMatchObject({ value: { outcome: mask, ...path } })
            actual.add(mask)
            return right(undefined)
          },
          { maxFaults, maxRuns: expected.size },
        )
        expect(report).toEqual(right({ runs: expected.size }))
        expect(actual).toEqual(expected)
      },
    ),
  )
})

it('compares in reference order and identifies the first edited log entry', async () => {
  const events = fc.array(fc.integer({ min: 0, max: 3 }), { maxLength: 10 })
  await checkProperty(
    'schedule-differences',
    fc.property(
      events,
      events,
      events,
      fc.boolean(),
      async (prefix, before, after, changedTotal) => {
        const first = [...prefix, ...before]
        const second = [...prefix, ...after]
        const report = await compareSchedules(
          async () => ({ events: first, total: 0 }),
          async () => ({ total: Number(changedTotal), events: second }),
        )
        let index = 0
        while (
          index < first.length &&
          index < second.length &&
          first[index] === second[index]
        )
          index++
        if (index < first.length || index < second.length)
          expect(report).toMatchObject({
            error: { error: { _tag: 'Changed:events', index } },
          })
        else if (changedTotal)
          expect(report).toMatchObject({
            error: { error: { _tag: 'Changed:total' } },
          })
        else expect(report).toEqual(right({ runs: 1 }))
      },
    ),
  )
})
