// Run this same file in each checkout. Omit --direct on versions that
// only accept generator bodies. Each invocation prints one JSON sample.
import assert from 'node:assert/strict'
import { getHeapStatistics } from 'node:v8'

import { acquire, all, left, retry, right, scoped } from '../src/index.ts'

const busy = left({ _tag: 'Busy' })
const jam = left({ _tag: 'Jam' })
const ok = right(1)
const open = () => 1
const success = { release: () => right(undefined) }
const failure = { release: () => jam }
async function* clean() {
  return yield* acquire(open, success)
}
async function* failed() {
  return yield* acquire(open, failure)
}
async function* both() {
  yield* acquire(open, failure)
  return yield* busy
}
async function* nested() {
  return yield* scoped(failed)
}
const x = await scoped(failed)
const y = await scoped(failed)
const refusals = [busy, jam] as const
const values = [ok, ok] as const
const mixed = [busy, x] as const
const distinct = [x, y] as const
const overlap = [all(mixed), x] as const
const eight = await Promise.all(Array.from({ length: 8 }, () => scoped(failed)))
const repeated = Array.from({ length: 8 }, () => x)
async function* leases() {
  for (let i = 0; i < 4; i++) yield* acquire(open, failure)
  return 1
}
const tasks = [() => ok, () => busy] as const
const policy = { attempts: 2, on: ['Busy'] } as const
let attempts = 0
async function* retryBody() {
  if (++attempts % 2) return yield* busy
  return 1
}

function allocated() {
  if (process.versions.bun) return undefined
  return (getHeapStatistics() as { total_allocated_bytes?: number })
    .total_allocated_bytes
}
const rows: Record<string, { ns: number; bytes?: number }> = {}
async function sample(
  name: string,
  run: () => unknown,
  expected: 'Left' | 'Right',
  n = 2048,
  sync = false,
) {
  const times: number[] = []
  const sizes: number[] = []
  let last: unknown
  for (let batch = 0; batch < 10; batch++) {
    const before = allocated()
    const start = performance.now()
    if (sync) for (let i = 0; i < n; i++) last = run()
    else for (let i = 0; i < n; i++) last = await run()
    const elapsed = performance.now() - start
    const after = allocated()
    assert.ok(
      last &&
        typeof last === 'object' &&
        '_tag' in last &&
        last._tag === expected,
    )
    if (batch < 3) continue
    times.push((elapsed * 1e6) / n)
    if (before !== undefined && after !== undefined)
      sizes.push((after - before) / n)
  }
  const median = (values: number[]) =>
    Math.round(values.sort((a, b) => a - b)[3]!)
  rows[name] = {
    ns: median(times),
    ...(sizes.length ? { bytes: median(sizes) } : {}),
  }
}
for (const [name, inputs] of Object.entries({
  values,
  refusals,
  mixed,
  distinct,
  overlap,
})) {
  await sample(
    name,
    () => all(inputs),
    name === 'values' ? 'Right' : 'Left',
    65536,
    true,
  )
}
await sample('eight', () => all(eight), 'Left', 8192, true)
await sample('repeated', () => all(repeated), 'Left', 8192, true)
await sample('four', () => scoped(leases), 'Left', 1024)
await sample('success', () => scoped(clean), 'Right')
await sample('release', () => scoped(failed), 'Left')
await sample('both', () => scoped(both), 'Left')
await sample('nested', () => scoped(nested), 'Left')
await sample('retry', () => retry(retryBody, policy), 'Right')
await sample('stop', () => retry(both, policy), 'Left')
await sample(
  'generator',
  () =>
    scoped(async function* (s) {
      return yield* s.forkRace(tasks)
    }),
  'Right',
  1024,
)
if (process.argv.includes('--direct'))
  await sample('direct', () => scoped((s) => s.forkRace(tasks)), 'Right', 1024)
console.log(JSON.stringify(rows))
