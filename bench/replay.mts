import assert from 'node:assert/strict'
import { getHeapStatistics } from 'node:v8'

import { right } from '../src/either.ts'
import {
  checkSchedules,
  compareSchedules,
  type Controls,
} from '../src/testing.ts'

// One line per complete workload. Compare fresh processes with the same
// fixture. V8's cumulative allocation counter includes collected objects.
function allocated() {
  if (process.versions.bun) return 0
  return getHeapStatistics().total_allocated_bytes
}

async function measure(name: string, run: () => Promise<void>) {
  await run()
  const before = allocated()
  const start = performance.now()
  await run()
  const ms = performance.now() - start
  const bytes = allocated() - before
  console.log(name, ms.toFixed(2), process.versions.bun ? 'n/a' : bytes)
}

const answers = { ready: 0, jam: 1 }
async function read({ choose }: Controls) {
  const events: number[] = []
  for (let i = 0; i < 9; i++)
    events.push(await choose.at(i % 2 ? 'east' : 'west', answers))
  return { events }
}

await measure('named', async () => {
  const report = await checkSchedules(read, () => right(undefined))
  assert.deepEqual(report, right({ runs: 512 }))
})

await measure('replay', async () => {
  const report = await compareSchedules(read, read)
  assert.deepEqual(report, right({ runs: 512 }))
})

// Consume a nested input, preserving a shared reference between two
// observations. A candidate receiving an already consumed plan will fail.
const plan = {
  tickets: Array.from({ length: 32 }, (_, id) => ({ id, cents: 100 + id })),
}
async function settle(_: Controls, input: typeof plan) {
  const paid = input.tickets.splice(0)
  return { paid, receipt: right(paid) }
}
await measure('generated', async () => {
  const report = await compareSchedules(settle, settle, {
    seed: 1,
    maxRuns: 512,
    generate: () => plan,
  })
  assert.deepEqual(report, right({ runs: 512, seed: 1 }))
  assert.equal(plan.tickets.length, 32)
})

await measure('shrink', async () => {
  for (let i = 0; i < 24; i++) {
    const report = await compareSchedules(
      read,
      async (controls) => {
        const { events } = await read(controls)
        if (events[2]) events.push(1)
        return { events }
      },
      { seed: 12, maxRuns: 1, shrink: true, maxContrasts: 9 },
    )
    assert.equal(report._tag, 'Left')
    assert.equal(report.error._tag, 'Violation')
    assert.equal(report.error.error._tag, 'Changed:events')
    assert.equal(report.error.contrast?.passing?.index, 2)
    assert.equal(
      report.error.outcome.events.reduce((a, b) => a + b),
      1,
    )
  }
})
