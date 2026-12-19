import assert from 'node:assert/strict'
import { getHeapStatistics } from 'node:v8'

import {
  attempt,
  either,
  left,
  retry,
  right,
  scoped,
  resource,
  type ScopeSignal,
} from '../src/index.ts'
import { exitSchema, parse } from '../src/schema.ts'

// Measure cumulative V8 allocation, including objects already collected.
// This is neither retained heap nor native memory.
function allocated() {
  if (process.versions.bun) return undefined
  const stats = getHeapStatistics() as { total_allocated_bytes?: number }
  return stats.total_allocated_bytes
}
const iterations = 4096

async function measure(
  name: string,
  run: () => Promise<number>,
  expected: number,
  units = iterations,
) {
  if (process.argv[2] && process.argv[2] !== name) return
  const samples = []
  for (let i = 0; i < 10; i++) {
    const before = allocated()
    const start = performance.now()
    const total = await run()
    const elapsed = performance.now() - start
    const after = allocated()
    assert.equal(total, expected)
    if (i >= 3)
      samples.push({
        ns: (elapsed * 1e6) / units,
        bytes: before && after ? (after - before) / units : 0,
      })
  }
  const time = samples.sort((a, b) => a.ns - b.ns)[3]!.ns
  const bytes = samples.sort((a, b) => a.bytes - b.bytes)[3]!.bytes
  console.log(
    name,
    Math.round(time),
    'ns/unit',
    bytes ? `${Math.round(bytes)} B/unit` : '',
  )
}

const busy = left({ _tag: 'Busy' })
const policy = { attempts: 3, on: ['Busy'] } as const
const schema = exitSchema()
const receipt = { _tag: 'Right', value: 1 }
const failed = {
  _tag: 'Left',
  error: {
    _tag: 'Suppressed',
    error: { _tag: 'Aborted', reason: 1 },
    suppressed: Array.from({ length: 8 }, (_, cause) => ({
      _tag: 'Rejected',
      cause,
    })),
  },
}
const success = () => right(1)
const jobs = [success, success, success, success] as const
const ready = Promise.resolve(right(1))
// oxlint-disable require-yield, typescript/promise-function-async
async function* empty() {
  return 1
}
async function* blocked() {
  return busy
}
async function* group(signal: ScopeSignal) {
  const result = yield* await signal.forkAll(jobs)
  return result[0]
}
async function* leased(signal: ScopeSignal) {
  return yield* signal.acquire(
    () => ready,
    () => {},
  )
}
const openFile = () => ({ value: 1, [Symbol.dispose]() {} })
const file = resource(openFile)
async function* openDirect(signal: ScopeSignal) {
  return (yield* signal.acquire(openFile)).value
}
async function* openDescription(signal: ScopeSignal) {
  return (yield* signal.acquire(file)).value
}
const database = resource(
  () => ready,
  () => {},
)
const transaction = resource(function* () {
  const id = yield* database
  return yield* resource(
    () => id,
    () => {},
  )
})
const connection = database.shared()
const freshPair = resource([database, database])
const sharedPair = resource([connection, connection])
async function* fresh(signal: ScopeSignal) {
  const [a, b] = yield* signal.acquire(freshPair)
  return a + b
}
async function* shared(signal: ScopeSignal) {
  const [a, b] = yield* signal.acquire(sharedPair)
  return a + b
}
async function* composed(signal: ScopeSignal) {
  return yield* signal.acquire(transaction)
}
async function* direct(signal: ScopeSignal) {
  const id = yield* signal.acquire(
    () => ready,
    () => {},
  )
  return yield* signal.acquire(
    () => id,
    () => {},
  )
}
async function* delegated(signal: ScopeSignal) {
  return yield* direct(signal)
}
async function* leasedAsync(signal: ScopeSignal) {
  return yield* signal.acquire(
    () => ready,
    async () => {},
  )
}
for (const [name, run, expected] of [
  ['scope', () => scoped(empty), 1],
  ['retry', () => retry(policy, blocked), -1],
  ['lease', () => scoped(leased), 1],
  ['disposable-direct', () => scoped(openDirect), 1],
  ['disposable-description', () => scoped(openDescription), 1],
  ['resource-pair', () => scoped(fresh), 2],
  ['resource-shared', () => scoped(shared), 2],
  ['resource-direct', () => scoped(direct), 1],
  ['resource-delegated', () => scoped(delegated), 1],
  ['resource-composed', () => scoped(composed), 1],
  ['lease-async', () => scoped(leasedAsync), 1],
  ['group', () => scoped(group), 1],
  [
    'attempt',
    () =>
      either(async function* () {
        return yield* attempt(success)
      }),
    1,
  ],
  [
    'pending',
    () =>
      either(async function* () {
        return yield* attempt(ready)
      }),
    1,
  ],
] as const) {
  await measure(
    name,
    async () => {
      let n = 0
      for (let i = 0; i < iterations; i++) {
        const result = await run()
        n += result._tag === 'Right' ? result.value : -1
      }
      return n
    },
    iterations * expected,
  )
}
// oxlint-enable require-yield, typescript/promise-function-async
for (const [name, input] of [
  ['parse', receipt],
  ['suppressed', failed],
] as const) {
  await measure(
    name,
    async () => {
      let n = 0
      for (let i = 0; i < iterations; i++) {
        const outcome = await parse(schema, input)
        if (outcome._tag === 'Right' && outcome.value._tag === input._tag) n++
      }
      return n
    },
    iterations,
  )
}
const items = Array.from({ length: iterations }, (_, i) => i)
await measure(
  'worker',
  async () => {
    const outcome = await scoped(async function* (scope) {
      let sum = 0
      for await (const { result } of scope.forkEach(
        items,
        { concurrency: 8 },
        success,
      ))
        sum += yield* result
      return sum
    })
    assert.equal(outcome._tag, 'Right')
    return outcome.value
  },
  iterations,
)

// A weak sample must not keep its signal alive. Wait a turn before GC so
// the WeakRef constructor's keep-alive guarantee has expired.
if (process.argv[2] === 'retained') {
  const gc = globalThis.gc
  assert.ok(gc, 'Run with node --expose-gc')
  for (let batch = 1; batch <= 4; batch++) {
    const signals: WeakRef<AbortSignal>[] = []
    for (let i = 0; i < 20_000; i++) {
      const result = await scoped(async function* (signal) {
        if (i % 100 === 0) signals.push(new WeakRef(signal))
        return yield* await signal.fork(success)
      })
      assert.equal(result._tag, 'Right')
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
    gc()
    gc()
    const live = signals.filter((ref) => ref.deref() !== undefined).length
    console.log({
      batch,
      live,
      sampled: signals.length,
      heap: process.memoryUsage().heapUsed,
    })
  }
}
