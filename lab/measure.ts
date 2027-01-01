import assert from 'node:assert/strict'
import { createHook } from 'node:async_hooks'
import { getHeapStatistics } from 'node:v8'

const iterations = 4096

// An immediate pair needs no caller await. Wrapping it in an async thunk
// would charge a promise and a microtask to the synchronous driver.
type Run = () => Promise<unknown> | readonly unknown[]

// Count the opportunities for another queued microtask to run while the
// caller waits. This includes the caller's own await. Only use resolved gates.
async function turns(run: Run) {
  let active = true
  let count = 0
  function tick() {
    if (active && ++count < 1000) queueMicrotask(tick)
  }
  queueMicrotask(tick)
  try {
    const result = run()
    if (!Array.isArray(result)) await result
  } finally {
    active = false
  }
  assert.ok(count < 1000, 'Microtask probe exceeded its bound')
  return count
}

function allocated() {
  return process.versions.bun ? 0 : getHeapStatistics().total_allocated_bytes
}

function median(values: number[]) {
  return Math.round(
    values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!,
  )
}

export async function measure(
  name: string,
  path: string,
  run: Run,
  batch: (iterations: number) => Promise<void>,
): Promise<void> {
  for (let i = 0; i < 3; i++) await batch(iterations)
  if (process.argv.includes('--promises')) {
    assert.ok(!process.versions.bun, 'Run the promise probe on Node')
    let count = 0
    const hook = createHook({
      init(_, type) {
        if (type === 'PROMISE') count++
      },
    })
    hook.enable()
    try {
      await batch(iterations)
    } finally {
      hook.disable()
    }
    console.log(path, name, (count / iterations).toFixed(2), 'promises/op')
    return
  }

  const times = []
  const bytes = []
  for (let i = 0; i < 7; i++) {
    const before = allocated()
    const start = performance.now()
    await batch(iterations)
    times.push(((performance.now() - start) * 1e6) / iterations)
    bytes.push((allocated() - before) / iterations)
  }
  const ticks = await turns(run)
  for (let i = 0; i < 5; i++) assert.equal(await turns(run), ticks)
  console.log(
    path,
    name,
    median(times),
    'ns/op',
    process.versions.bun ? 'n/a' : median(bytes),
    'B/op',
    ticks,
    'ticks/op',
  )
}
