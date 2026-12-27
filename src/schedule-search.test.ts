import { expect, it } from 'vitest'

import { right } from './either.ts'
import { runSchedule, type Scenario } from './schedule.ts'
import { checkSchedules, type Controls } from './testing.ts'

// Independent depth-first oracle. Count in mixed radix, discovering the radix
// at each position from the actual run. Carry from the right and forget the
// suffix, since a different answer can change the rest of the scenario.
async function enumerate(scenario: Scenario<unknown>, maxFaults?: number) {
  const digits: number[] = []
  const paths = new Set<string>()
  for (;;) {
    const run = await runSchedule(
      scenario,
      { maxFaults },
      (enabled, i) => enabled[digits[i] ?? 0]!,
    )
    if (run._tag === 'Left') throw new Error(JSON.stringify(run.error))
    const { decisions } = run.value
    paths.add(JSON.stringify(decisions))
    let i = decisions.length - 1
    while (i >= 0 && (digits[i] ?? 0) + 1 === decisions[i]!.enabled.length) i--
    if (i < 0) return paths
    digits.length = i + 1
    digits[i] = (digits[i] ?? 0) + 1
  }
}

async function compare(scenario: Scenario<unknown>, maxFaults?: number) {
  const expected = await enumerate(scenario, maxFaults)
  const actual = new Set<string>()
  let last = 0
  const report = await checkSchedules(
    scenario,
    (_, { decisions }) => {
      // A caller can keep a replay. Advancing siblings must leave it intact.
      Object.freeze(decisions)
      for (const decision of decisions) {
        Object.freeze(decision.enabled)
        Object.freeze(decision)
      }
      const deviations = decisions.filter(
        (d) => d.selected !== d.enabled[0],
      ).length
      expect(deviations).toBeGreaterThanOrEqual(last)
      last = deviations
      actual.add(JSON.stringify(decisions))
      return right(undefined)
    },
    {
      maxRuns: expected.size,
      ...(maxFaults === undefined ? {} : { maxFaults }),
    },
  )
  expect(report).toEqual(right({ runs: expected.size }))
  expect(actual).toEqual(expected)
}

it('matches depth-first enumeration on every shape of a three-level conditional binary tree', async () => {
  // Each bit opens an internal node. Closed nodes return immediately.
  for (let mask = 0; mask < 128; mask++) {
    await compare(async ({ choose }) => {
      let node = 0
      while (node < 7 && (mask & (1 << node)) !== 0)
        node = 2 * node + (await choose(1, 2))
      return node
    })
  }
})

it('matches the complete paths when a gate cancels a timer or introduces new choices', async () => {
  async function race({ choose, gate, sleep }: Controls) {
    const controller = new AbortController()
    const timer = sleep(2, controller.signal).then(async () => {
      if (!controller.signal.aborted && (await choose(false, true)))
        await gate('commit')
    })
    const cancel = gate('cancel').then(() => controller.abort())
    const write = gate('write').then(async () => {
      const route = await choose('skip', 'commit', 'wait')
      if (route === 'commit') await gate('commit')
      if (route === 'wait') await sleep(2)
    })
    await Promise.all([timer, cancel, write])
  }
  for (const faults of [0, 1, undefined]) await compare(race, faults)
})

it('retains a changed enabled set after a shared stretch and drops only forced tails', async () => {
  await compare(async ({ choose, gate }) => {
    const wide = await choose(false, true)
    await gate('same')
    if (wide) await choose(1, 2, 3)
    else await choose(1, 2)
    await gate('same')
    await choose('stay', 'leave')
    await gate('done')
  })
})

it('matches depth-first enumeration for mixed named and positional answers', async () => {
  async function desks({ choose, gate }: Controls) {
    const read = (site: string) => choose.at(site, { ready: 1, jam: 0 })
    const [west, east, spare] = await Promise.all([
      read('west'),
      read('east'),
      choose(true, false),
    ])
    if (spare && !west) await read('west')
    if (!east) await Promise.all([gate('east'), gate('west')])
  }
  for (const faults of [0, 1, 2, undefined]) await compare(desks, faults)
})
