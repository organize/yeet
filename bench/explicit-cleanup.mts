// node bench/explicit-cleanup.mts
// Compare settled failures without charging the join for resource disposal.
import assert from 'node:assert/strict'
import { getHeapStatistics } from 'node:v8'

import { left } from '../src/either.ts'
import { acquire, all, scoped } from '../src/index.ts'

const busy = left({ _tag: 'Busy' })
const jam = left({ _tag: 'Jam' })
const inputs = [busy, jam] as const
const failed = await scoped(async function* () {
  return yield* acquire(() => 1, { release: () => jam })
})
const mixed = [busy, failed] as const
const nested = all(mixed)
const repeated = [nested, failed] as const

function allocated() {
  return (getHeapStatistics() as { total_allocated_bytes?: number })
    .total_allocated_bytes
}

function measure(label: string, run: () => unknown, expected?: unknown) {
  // Use a longer window on the zero-allocation path. V8 can account for
  // a whole allocation page at a time.
  const n = expected === undefined ? 65_536 : 524_288
  const samples: number[] = []
  let last: unknown
  for (let batch = 0; batch < 12; batch++) {
    const before = allocated()
    for (let i = 0; i < n; i++) {
      last = run()
      if (expected !== undefined) assert.equal(last, expected)
    }
    const after = allocated()
    if (batch >= 5 && before !== undefined && after !== undefined)
      samples.push((after - before) / n)
  }
  assert.ok(last)
  const median = samples.sort((a, b) => a - b)[3]
  if (median !== undefined) console.log(label, median.toFixed(2), 'B/call')
  return median
}
const ordinary = measure('two refusals', () => all(inputs), busy)
measure('refusal + release', () => all(mixed))
measure('overlapping reports', () => all(repeated))
if (ordinary !== undefined) {
  // Allow measurement overhead below one byte per call.
  assert.ok(ordinary < 1)
} else
  console.log('Allocation check requires Node with V8 total_allocated_bytes.')
