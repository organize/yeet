import assert from 'node:assert/strict'
import { getHeapStatistics } from 'node:v8'

import {
  acquire,
  spawn,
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
import { consume } from '../src/stream.ts'

// Measure cumulative V8 allocation, including objects already collected.
// This is neither retained heap nor native memory.
function allocated() {
  if (process.versions.bun) return undefined
  const stats = getHeapStatistics() as { total_allocated_bytes?: number }
  return stats.total_allocated_bytes
}
const iterations = process.argv.includes('--long') ? 16_384 : 4096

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

const busy = left({ _tag: 'Busy', retryAfter: 0 })
const refuse = () => busy
const perTag = {
  attempts: 3,
  on: { Busy: (error: typeof busy.error) => error.retryAfter },
}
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
// oxlint-disable require-yield
async function* empty() {
  return 1
}
async function* blocked() {
  return yield* busy
}
async function* group(signal: ScopeSignal) {
  const result = yield* signal.forkAll(jobs)
  return result[0]
}
async function* forked(signal: ScopeSignal) {
  return yield* signal.fork(success)
}
async function* singleton(signal: ScopeSignal) {
  const [value] = yield* signal.forkAll([success])
  return value
}
async function* forkPair(signal: ScopeSignal) {
  const first = signal.fork(success)
  const second = signal.fork(success)
  return (yield* first) + (yield* second)
}
async function* local(signal: ScopeSignal) {
  const answer = await signal.fork(success).join()
  return yield* answer
}
async function start(signal: ScopeSignal) {
  return signal.fork(success)
}
async function join(signal: ScopeSignal) {
  return signal.fork(success).join()
}
async function* extracted(signal: ScopeSignal) {
  const job = await start(signal)
  return yield* job
}
async function* spawned() {
  const handle = yield* spawn(success)
  return yield* handle.join()
}
async function* leased() {
  return yield* acquire(
    () => ready,
    () => {},
  )
}
const openTyped = () => ready
const typed = { release: () => right(undefined) }
const typedLeaf = resource(openTyped, typed)
const typedBuilder = resource(function* () {
  return yield* typedLeaf
})
async function* leasedTyped() {
  return yield* acquire(openTyped, typed)
}
async function* composedTyped() {
  return yield* typedBuilder
}
const openFile = () => ({ value: 1, [Symbol.dispose]() {} })
const file = resource(openFile)
async function* openDirect() {
  return (yield* acquire(openFile)).value
}
async function* openDescription() {
  return (yield* file).value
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
async function* fresh() {
  const [a, b] = yield* freshPair
  return a + b
}
async function* shared() {
  const [a, b] = yield* sharedPair
  return a + b
}
async function* composed() {
  return yield* transaction
}
const sharedTransaction = transaction.shared()
async function* sharedBuilder() {
  return yield* sharedTransaction
}
const monitored = resource(async function* () {
  yield* spawn(success)
  return yield* acquire(openTyped, typed)
})
async function* monitoredLease() {
  return yield* monitored
}
const nestedTransaction = resource(function* () {
  return yield* transaction
})
async function* nested() {
  return yield* nestedTransaction
}
async function* direct() {
  const id = yield* acquire(
    () => ready,
    () => {},
  )
  return yield* acquire(
    () => id,
    () => {},
  )
}
async function* delegated() {
  return yield* direct()
}
async function* leasedAsync() {
  return yield* acquire(
    () => ready,
    async () => {},
  )
}
for (const [name, run, expected] of [
  ['scope', () => scoped(empty), 1],
  ['scope-direct', () => scoped(success), 1],
  ['scope-refused', () => scoped(blocked), -1],
  ['scope-direct-refused', () => scoped(refuse), -1],
  ['retry', () => retry(blocked, policy), -1],
  ['retry-tag', () => retry(blocked, perTag), -1],
  ['retry-direct', () => retry(refuse, policy), -1],
  ['retry-direct-tag', () => retry(refuse, perTag), -1],
  ['fork', () => scoped(forked), 1],
  ['singleton', () => scoped(singleton), 1],
  ['fork-pair', () => scoped(forkPair), 2],
  ['fork-native', () => scoped(local), 1],
  ['fork-async-return', () => scoped(start), 1],
  ['fork-async-join', () => scoped(join), 1],
  ['fork-helper', () => scoped(extracted), 1],
  ['spawn', () => scoped(spawned), 1],
  ['lease', () => scoped(leased), 1],
  ['disposable-direct', () => scoped(openDirect), 1],
  ['disposable-description', () => scoped(openDescription), 1],
  ['resource-pair', () => scoped(fresh), 2],
  ['resource-shared', () => scoped(shared), 2],
  ['resource-direct', () => scoped(direct), 1],
  ['resource-delegated', () => scoped(delegated), 1],
  ['resource-nested', () => scoped(nested), 1],
  ['resource-composed', () => scoped(composed), 1],
  ['resource-shared-builder', () => scoped(sharedBuilder), 1],
  ['resource-monitored', () => scoped(monitoredLease), 1],
  ['lease-typed', () => scoped(leasedTyped), 1],
  ['resource-typed', () => scoped(composedTyped), 1],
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
        n += result._tag === 'Right' ? result.value : result === busy ? -1 : 0
      }
      return n
    },
    iterations * expected,
  )
}
// oxlint-enable require-yield

// Amortize the scope and disposal stack. Both fixtures report per lease,
// so a faster scope cannot mask the cost of each additional delegation.
const loopSize = 64
const closeLease = () => {}
async function* repeated() {
  let total = 0
  for (let i = 0; i < loopSize; i++)
    total += yield* acquire(openTyped, closeLease)
  return total
}
const single = resource(openTyped, closeLease)
const batch = resource(function* () {
  let total = 0
  for (let i = 0; i < loopSize; i++) total += yield* single
  return total
})
async function* repeatedBuilder() {
  return yield* batch
}
for (const [name, body] of [
  ['lease-loop', repeated],
  ['resource-loop', repeatedBuilder],
] as const) {
  await measure(
    name,
    async () => {
      let n = 0
      for (let i = 0; i < iterations / loopSize; i++) {
        const outcome = await scoped(body)
        n += outcome._tag === 'Right' ? outcome.value : -1
      }
      return n
    },
    iterations,
  )
}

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

// A single delivered item includes the cost of closing a live reader.
async function* rows() {
  yield 1
  yield 2
}
const stop = () => busy
async function* stopWorkers(s: ScopeSignal) {
  for await (const { result } of s.forkEach(
    rows(),
    { concurrency: 1 },
    success,
  )) {
    return yield* result
  }
  return 0
}
async function* stopSelection(s: ScopeSignal) {
  for await (const [, value] of s.select({ rows })) return yield* right(value)
  return 0
}
async function firstRow(items: AsyncIterable<number>) {
  for await (const value of items) return value
  return 0
}
async function* stopBroadcast(s: ScopeSignal) {
  const { first } = yield* s.broadcast(rows, { first: firstRow }, { maxLag: 1 })
  return first
}
for (const [name, run] of [
  ['worker-stop', stopWorkers],
  ['select-stop', stopSelection],
  ['broadcast-stop', stopBroadcast],
] as const) {
  await measure(
    name,
    async () => {
      let count = 0
      for (let i = 0; i < iterations; i++) {
        const outcome = await scoped(run)
        if (outcome._tag === 'Right') count += outcome.value
      }
      return count
    },
    iterations,
  )
}
await measure(
  'consume-stop',
  async () => {
    let count = 0
    for (let i = 0; i < iterations; i++)
      if ((await consume(rows(), { each: stop })) === busy) count++
    return count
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
        return yield* signal.fork(success)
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
// Keep the description outside the loop. Each run owns a new candidate set.
for (const width of [2, 8, 32]) {
  for (const mode of ['ready', 'late', 'nested'] as const) {
    const name = `first-${mode}-${width}`
    if (process.argv[2] && process.argv[2] !== name) continue
    let closed = 0
    const late = resource(
      async (s) => {
        if (!s.aborted)
          await new Promise<void>((resolve) => {
            s.addEventListener('abort', () => resolve(), { once: true })
          })
        return 1
      },
      () => {
        closed++
      },
    )
    const leaf = resource(
      () => 1,
      () => {
        closed++
      },
    )
    const nested = resource.first([leaf, leaf])
    const search = resource.first(
      Array.from({ length: width }, (_, index) =>
        mode === 'nested' ? nested : mode === 'late' && index ? late : leaf,
      ),
    )
    const expected = width * (mode === 'nested' ? 2 : 1)
    const count = iterations / width
    await measure(
      name,
      async () => {
        closed = 0
        let delivered = 0
        for (let i = 0; i < count; i++) {
          const outcome = await scoped(async function* () {
            const value = yield* search
            assert.equal(closed, (i + 1) * expected - 1)
            return value
          })
          if (outcome._tag === 'Right') delivered += outcome.value
        }
        assert.equal(closed, count * expected)
        return delivered
      },
      count,
      count,
    )
  }
}

if (process.argv[2] === 'first-retained') {
  const gc = globalThis.gc
  assert.ok(gc, 'Run with node --expose-gc')
  for (const width of [2, 8, 32]) {
    const refs: WeakRef<AbortSignal>[] = []
    const leaf = resource(
      (s) => {
        refs.push(new WeakRef(s))
        return 1
      },
      () => {},
    )
    const search = resource.first(Array.from({ length: width }, () => leaf))
    const sample = async () => {
      await new Promise<void>((resolve) => setImmediate(resolve))
      gc()
      gc()
      return {
        live: refs.filter((r) => r.deref()).length,
        heap: process.memoryUsage().heapUsed,
      }
    }
    const result = await scoped(async function* () {
      for (let i = 0; i < 128; i++) yield* search
      return await sample()
    })
    assert.equal(result._tag, 'Right')
    const after = await sample()
    assert.equal(result.value.live, 128)
    assert.equal(after.live, 0)
    console.log({
      width,
      sampled: refs.length,
      during: result.value,
      after,
    })
  }
}
