import assert from 'node:assert/strict'
import { once } from 'node:events'
import { it } from 'vitest'

import { acquire, attempt, left, right, scoped } from './index.ts'

// The baggage carousel has a 100-bag shift. Oversized luggage goes first.
// A passenger has checked in the carousel itself.
async function dispatch(mode: 'shift' | 'stop' | 'jam') {
  const opened: string[] = []
  const closed: string[] = []
  const completed: string[] = []
  const tickets = new Set<string>()
  const returned: string[] = []
  const full = Promise.withResolvers<void>()
  const jam = new Error('Belt 3 ate its own return label')
  let pulls = 0
  let peak = 0
  let released = false
  let usedAfterClose = false

  function* cursor(name: string, count: number) {
    opened.push(name)
    try {
      for (let id = 1; id <= count; id++) {
        pulls++
        yield `${name}/${id}`
      }
    } finally {
      closed.push(name)
    }
  }

  const jobs = Iterator.concat(
    cursor('retry', mode === 'shift' ? 3 : 200),
    cursor('fresh', 1000),
  ).take(100)

  const outcome = await scoped(async function* (signal) {
    const belt = yield* acquire(
      () => tickets,
      (active) => {
        assert.equal(active.size, 0)
        released = true
      },
    )
    for await (const job of signal.forkEach(
      jobs,
      { concurrency: 4 },
      async function* (id, worker) {
        // The airport database only knows about yesterday's flights.
        const route = yield* worker.forkFirst([
          () => left({ _tag: 'FlightNotFound', id }),
          () => right({ id, gate: 'Lost property' }),
        ])
        const ticket = yield* acquire(
          () => {
            belt.add(route.id)
            peak = Math.max(peak, belt.size)
            if (belt.size === 4) full.resolve()
            return route.id
          },
          (code) => {
            usedAfterClose ||= released
            assert.ok(belt.delete(code))
            if (worker.aborted) returned.push(code)
            if (mode === 'jam' && code === 'retry/3') throw jam
          },
        )
        if (mode !== 'shift') {
          // Don't let the lead bag arrive until three siblings own tickets.
          if (ticket === 'retry/1') await full.promise
          else if (!worker.aborted) await once(worker, 'abort')
        }
        return yield* attempt(() => {
          worker.throwIfAborted()
          return ticket
        })
      },
    )) {
      completed.push(yield* job.result)
      if (mode !== 'shift') break
    }
    return completed.length
  })

  assert.ok(released)
  assert.ok(!usedAfterClose)
  assert.equal(tickets.size, 0)
  assert.ok(peak <= 4)
  assert.deepEqual(closed, opened)
  if (mode === 'shift') {
    assert.deepEqual(opened, ['retry', 'fresh'])
    assert.equal(pulls, 100)
    assert.equal(new Set(completed).size, 100)
    assert.equal(completed.filter((id) => id.startsWith('fresh/')).length, 97)
    assert.deepEqual(returned, [])
    assert.deepEqual(outcome, right(100))
  } else {
    assert.deepEqual(opened, ['retry'])
    assert.equal(peak, 4)
    assert.deepEqual(completed, ['retry/1'])
    assert.ok(pulls <= 5, 'four active bags and at most one refill')
    assert.deepEqual(returned.sort(), ['retry/2', 'retry/3', 'retry/4'])
    if (mode === 'jam') {
      assert.equal(outcome._tag, 'Left')
      assert.deepEqual(outcome.error, {
        _tag: 'CleanupFailed',
        failures: [{ cause: { _tag: 'Rejected', cause: jam } }],
      })
    } else assert.deepEqual(outcome, right(1))
  }
}

it('limits pulls from concatenated queues', async () => {
  for (const mode of ['stop', 'jam', 'shift'] as const) await dispatch(mode)
})
