import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { getHeapStatistics } from 'node:v8'

import { createTrace, type Trace } from '../src/diagnostics.ts'
import { right, scoped, type ScopeSignal } from '../src/index.ts'

const inputs = Array.from({ length: 64 }, (_, i) => i)
const jobs = inputs.map((i) => () => right(i))
const total = inputs.reduce((a, b) => a + b, 0)
const concurrency = 8
const now = () => performance.now()

async function* burst(scope: ScopeSignal) {
  const values = yield* await scope.forkAll(jobs)
  return values.reduce((a, b) => a + b, 0)
}

async function* slow(scope: ScopeSignal) {
  let launched = 0
  let consumed = 0
  let sum = 0
  for await (const { result } of scope.forkEach(
    inputs,
    { concurrency },
    (item) => {
      launched++
      return right(item)
    },
  )) {
    sum += yield* result
    consumed++
    if (consumed % 4 === 0) {
      await setImmediate()
      assert.ok(launched - consumed <= concurrency)
    }
  }
  assert.equal(launched, inputs.length)
  return sum
}

async function cancel(traced: boolean) {
  const controller = new AbortController()
  const trace = traced ? createTrace(controller) : undefined
  let aborted = 0
  const job = scoped(
    trace?.signal ?? controller.signal,
    async function* (owner) {
      // oxlint-disable-next-line typescript/promise-function-async
      const tasks = inputs.map(() =>
        owner.fork(async (child) => {
          await new Promise<void>((resolve) =>
            child.addEventListener(
              'abort',
              () => {
                aborted++
                resolve()
              },
              { once: true },
            ),
          )
          return right(0)
        }),
      )
      return yield* (await Promise.all(tasks))[0]!
    },
  )
  const start = now()
  controller.abort('stop')
  const outcome = await job
  const elapsed = now() - start
  assert.equal(aborted, inputs.length)
  assert.equal(outcome._tag, 'Left')
  assert.equal(trace?.snapshot().pending.length ?? 0, 0)
  return elapsed
}

async function batch(body: typeof burst | typeof slow, traced: boolean) {
  const start = now()
  const trace = traced ? createTrace() : undefined
  const result = await (trace ? scoped(trace.signal, body) : scoped(body))
  const elapsed = now() - start
  assert.equal(result._tag, 'Right')
  assert.equal(result.value, total)
  if (trace) {
    const { events, pending } = trace.snapshot()
    assert.equal(pending.length, 0)
    assert.equal(events.length, 3 * (1 + inputs.length))
  }
  return elapsed
}

function allocated() {
  if (process.versions.bun) return 0
  return (getHeapStatistics() as { total_allocated_bytes: number })
    .total_allocated_bytes
}

async function measure(
  name: string,
  traced: boolean,
  run: () => Promise<number>,
) {
  for (let i = 0; i < 100; i++) await run()
  const samples: number[] = []
  const start = allocated()
  for (let i = 0; i < 1000; i++) samples.push(await run())
  const bytes = (allocated() - start) / samples.length
  samples.sort((a, b) => a - b)
  const us = (p: number) =>
    Math.round(samples[Math.ceil(samples.length * p) - 1]! * 1000)
  console.log(
    name,
    traced ? 'on' : 'off',
    us(0.5),
    us(0.95),
    us(0.99),
    bytes ? Math.round(bytes) : '-',
  )
}

async function heap() {
  await setImmediate()
  if (process.versions.bun) Bun.gc(true)
  else {
    assert.ok(globalThis.gc, 'Run Node with --expose-gc')
    globalThis.gc()
    globalThis.gc()
  }
  return process.memoryUsage().heapUsed
}

async function retain(traced: boolean) {
  const signals: WeakRef<AbortSignal>[] = []
  const recordings: Trace[] = []
  const before = await heap()
  for (let i = 0; i < 256; i++) {
    const trace = traced ? createTrace() : undefined
    if (trace) recordings.push(trace)
    const result = await scoped(
      trace?.signal ?? new AbortController().signal,
      async function* (scope) {
        signals.push(new WeakRef(scope))
        return yield* burst(scope)
      },
    )
    assert.equal(result._tag, 'Right')
  }
  const held = await heap()
  const live = signals.filter((ref) => ref.deref() !== undefined).length
  recordings.length = 0
  const after = await heap()
  console.log('heap', traced ? 'on' : 'off', {
    held: held - before,
    released: after - before,
    live,
    sampled: signals.length,
  })
}

console.log('case trace p50_us p95_us p99_us allocated_B')
for (const traced of [false, true]) {
  await measure('burst', traced, async () => batch(burst, traced))
  await measure('slow', traced, async () => batch(slow, traced))
  await measure('cancel', traced, async () => cancel(traced))
  await retain(traced)
}

// Inspect a single open root after its children have all settled. The timing
// excludes creating the history and includes reading the returned view.
async function inspect(workers: number, capacity?: number) {
  const trace = createTrace(capacity === undefined ? {} : { capacity })
  const result = await scoped(trace.signal, async function* (owner) {
    const jobs = Array.from({ length: workers }, (_, i) => i)
    for await (const { result } of owner.forkEach(
      jobs,
      { concurrency },
      (item) => right(item),
    ))
      yield* result
    const history = trace.snapshot()
    assert.equal(history.dropped + history.events.length, workers * 3 + 1)
    assert.equal(
      history.events.length,
      Math.min(capacity ?? Infinity, workers * 3 + 1),
    )
    function sample(read: () => number) {
      const samples: number[] = []
      for (let i = 0; i < 121; i++) {
        const start = now()
        const count = read()
        const elapsed = now() - start
        assert.equal(count, 1)
        if (i >= 20) samples.push(elapsed)
      }
      return Math.round(samples.sort((a, b) => a - b)[50]! * 1e6)
    }
    console.log(
      workers,
      history.events.length,
      sample(() => trace.pending().length),
      sample(() => trace.snapshot().pending.length),
    )
  })
  assert.equal(result._tag, 'Right')
  assert.equal(trace.pending().length, 0)
}

console.log('workers retained pending_ns snapshot_ns')
for (const count of [100, 10000, 50000]) await inspect(count)
await inspect(50000, 1024)
await inspect(50000, 0)
