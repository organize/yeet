import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'

import { formatTrace } from '../src/diagnostics.ts'
import { cleanupFailed, left, resource, right, scoped } from '../src/index.ts'
import { checkSchedules, schedule, type Controls } from '../src/testing.ts'

// The Museum of Unique Objects has two entrances and exactly one ticket #1.
function museum(policy: 'separate' | 'shared' | 'reserved', jammed = false) {
  return async ({ signal, gate }: Controls) => {
    const printed: number[] = []
    const receipts: number[] = []
    const events: string[] = []
    let rolls = 0
    const paper = resource(
      async () => {
        await gate('load roll')
        const id = ++rolls
        events.push(`load ${id}`)
        let next = 1
        return {
          id,
          async issue(desk: string) {
            await gate(`reserve ${desk}`)
            const ticket = next
            // A shared counter still has a race if the printer can suspend
            // between reading the number and advancing the roll.
            if (policy === 'reserved') next++
            await gate(`print ${desk}`)
            if (policy !== 'reserved') next++
            return ticket
          },
        }
      },
      {
        release: (roll) => {
          events.push(`unload ${roll.id}`)
          return jammed
            ? left({ _tag: 'PaperJam', roll: roll.id })
            : right(undefined)
        },
      },
    )
    const roll = policy === 'separate' ? paper : paper.shared()
    function desk(name: string) {
      return resource(function* () {
        const tickets = yield* roll
        yield* resource(
          async () => {
            await gate(`open ${name}`)
            events.push(`open ${name}`)
          },
          () => {
            events.push(`close ${name}`)
          },
        )
        return async () => {
          const ticket = await tickets.issue(name)
          printed.push(ticket)
          return right(ticket)
        }
      })
    }
    const entrances = resource({ east: desk('east'), west: desk('west') })
    const result = await scoped(signal, async function* (s) {
      const sales = yield* s.forkAll(yield* entrances)
      receipts.push(sales.east, sales.west)
      return sales
    })
    return { printed, receipts, events, rolls, result }
  }
}

function unique({
  printed,
  receipts,
}: {
  printed: number[]
  receipts: number[]
}) {
  if (printed.length !== 2 || receipts.length !== 2)
    return left({ _tag: 'MissingSale' })
  if (new Set(printed).size !== 2) return left({ _tag: 'Duplicate', printed })
  return right(undefined)
}

// Two rolls always duplicate #1. One roll makes the bug intermittent.
const separate = await schedule(museum('separate'))
assert.equal(separate._tag, 'Right')
assert.equal(separate.value.outcome.rolls, 2)
assert.deepEqual(separate.value.outcome.printed, [1, 1])

const broken = museum('shared')
const report = await checkSchedules(broken, unique, {
  shrink: true,
  maxContrasts: 8,
})
assert.equal(report._tag, 'Left')
assert.equal(report.error._tag, 'Violation')
assert.equal(report.error.error._tag, 'Duplicate')
assert.ok(report.error.runs > 1)
const { replay, contrast } = report.error
const passing = contrast?.passing
assert.ok(passing)
assert.deepEqual(passing.outcome.printed, [1, 2])
console.log(
  'At the fork ·',
  replay.decisions[passing.index]!.selected,
  'duplicates ·',
  passing.replay.decisions[passing.index]!.selected,
  'passes',
)
const failure = await schedule(broken, { replay, trace: true })
assert.equal(failure._tag, 'Right')
assert.deepEqual(failure.value.outcome, report.error.outcome)
assert.equal(failure.value.outcome.result._tag, 'Right')
assert.equal(failure.value.outcome.rolls, 1)
assert.deepEqual(failure.value.outcome.printed, [1, 1])

// Keep exactly the same choices. Move the increment across one await.
const fixed = museum('reserved')
const repaired = await schedule(fixed, { replay })
assert.equal(repaired._tag, 'Right')
assert.deepEqual(repaired.value.outcome.printed, [1, 2])
console.log('Two successful sales · one shared roll · duplicate ticket #1')
console.log(
  replay.decisions
    .slice(-4)
    .map((d) => d.selected.split('#')[0])
    .join(' → '),
)
console.log(
  'Same decisions, reserved before printing · tickets',
  repaired.value.outcome.printed,
)
if (process.argv[2] === 'trace') {
  const success = await schedule(broken, { replay: passing, trace: true })
  assert.equal(success._tag, 'Right')
  console.log(formatTrace(failure.value, success.value))
}

// How often did the repair change a visitor's ticket? Run the old desk
// against each exact order from the new desk, even when both sales succeed.
let changed = 0
const checked = await checkSchedules(fixed, async (outcome, replay) => {
  const old = await schedule(broken, { replay })
  if (old._tag === 'Left') return old
  const previous = old.value.outcome
  assert.deepEqual(previous.events, outcome.events)
  if (!isDeepStrictEqual(previous.receipts, outcome.receipts)) {
    changed++
    assert.deepEqual(previous.printed, [1, 1])
  }
  const { events, result, rolls, printed, receipts } = outcome
  assert.equal(rolls, 1)
  assert.equal(result._tag, 'Right')
  assert.deepEqual(
    [...printed].sort((a, b) => a - b),
    [1, 2],
  )
  assert.deepEqual(
    [...receipts].sort((a, b) => a - b),
    [1, 2],
  )
  assert.equal(events.at(-1), 'unload 1')
  assert.equal(events.length, 6)
  return unique(outcome)
})
assert.deepEqual(checked, right({ runs: 12 }))
assert.equal(changed, 8)
console.log(
  `${changed} of 12 orders changed a visitor’s ticket. Same desks, same roll.`,
)

const jam = await schedule(museum('reserved', true), { replay })
assert.equal(jam._tag, 'Right')
assert.deepEqual(
  jam.value.outcome.result,
  left(cleanupFailed([{ _tag: 'PaperJam', roll: 1 }])),
)
assert.deepEqual(jam.value.outcome.printed, [1, 2])
console.log(
  '12 schedules reconciled · unloading jammed after both sales · do not reprint',
)
