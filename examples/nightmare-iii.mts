import assert from 'node:assert/strict'

import { either, right } from '../src/index.ts'

async function dispatch(retries: number, stopAfter: number) {
  const opened: string[] = []
  const closed: string[] = []
  const completed: string[] = []

  function* cursor(name: string, count: number) {
    opened.push(name)
    try {
      for (let id = 1; id <= count; id++) yield `${name}/${id}`
    } finally {
      closed.push(name)
    }
  }

  const jobs = Iterator.concat(
    cursor('retry', retries),
    cursor('fresh', 1000),
  ).take(100)
  const outcome = await either(async function* ({ signal }) {
    for await (const job of signal.forkEach(jobs, { concurrency: 4 }, (id) =>
      right(id),
    )) {
      completed.push(yield* job.result)
      if (completed.length === stopAfter) break
    }
    return completed.length
  })

  assert.deepEqual(outcome, right(completed.length))
  assert.deepEqual(closed, opened)
  return { opened, completed }
}

const incident = await dispatch(200, 1)
assert.deepEqual(incident.opened, ['retry'])
assert.equal(incident.completed.length, 1)
console.log(
  'Incident after one retry. Retry cursor closed. Fresh cursor never opened.',
)

const shift = await dispatch(3, Infinity)
assert.deepEqual(shift.opened, ['retry', 'fresh'])
assert.equal(shift.completed.length, 100)
assert.equal(shift.completed.filter((id) => id.startsWith('fresh/')).length, 97)
console.log(
  'Full shift completed 3 retries and 97 fresh jobs. Both cursors closed.',
)
