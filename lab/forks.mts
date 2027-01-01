import assert from 'node:assert/strict'

import {
  acquire,
  cleanupFailed,
  left,
  right,
  scoped,
  type Either,
  type ScopeSignal,
} from '../src/index.ts'
import { measure } from './measure.ts'

type Task = () => Either<'busy', number>

// A single pull of a successful numeric fork. Isolate the last await
// in Cursor.next without patching Yeet or changing how the child runs.
const resume = Promise.resolve()
function cursor(s: ScopeSignal, mode: 'await' | 'shared' | 'skip' | 'queued') {
  const job = s.fork(() => right(1))
  return {
    [Symbol.asyncIterator]() {
      if (mode === 'queued')
        return {
          next() {
            const { promise, resolve, reject } =
              Promise.withResolvers<IteratorResult<never, number>>()
            void job.join().then((result) => {
              if (result._tag === 'Left') return reject(result.error)
              queueMicrotask(() => resolve({ done: true, value: result.value }))
            }, reject)
            return promise
          },
        }
      return {
        async next(): Promise<IteratorResult<never, number>> {
          const outcome = await job.join()
          if (outcome._tag === 'Left') throw new Error('Unexpected failure')
          const value = outcome.value
          // The production cursor awaits even a primitive to preserve ordering.
          // oxlint-disable-next-line typescript/await-thenable
          if (mode === 'await') await value
          if (mode === 'shared') await resume
          return { done: true, value }
        },
      }
    },
  }
}

const cases = {
  inline: (task: Task) => scoped(task),
  handle: (task: Task) => scoped((s) => s.fork(task)),
  join: (task: Task) => scoped((s) => s.fork(task).join()),
  delegate: (task: Task) =>
    scoped(async function* (s) {
      return yield* s.fork(task)
    }),
  inspect: (task: Task) =>
    scoped(async (s) => {
      const result = await s.fork(task).join()
      if (result._tag === 'Left') return result
      return right(result.value)
    }),
  generator: (task: Task) =>
    scoped((s) =>
      s.fork(async function* () {
        return yield* task()
      }),
    ),
}

for (const [path, task] of [
  ['success', () => right(1)],
  ['failure', () => left('busy')],
] as const) {
  const variants = Object.entries(cases)
  if (process.argv.includes('--reverse')) variants.reverse()
  for (const [name, start] of variants) {
    const run = () => start(task)
    assert.deepEqual(await run(), task())
    await measure(name, path, run, async (iterations) => {
      let sum = 0
      for (let i = 0; i < iterations; i++) {
        const exit = await run()
        if (exit._tag === 'Right') sum += exit.value
        else if (exit.error === 'busy') sum--
      }
      assert.equal(sum, path === 'success' ? iterations : -iterations)
    })
  }
}

// Keep separate controls for overlapping children and release work. A
// refused release must arrive once, after the child gives up the resource.
const workloads = {
  pair: () =>
    scoped(async function* (s) {
      const a = s.fork(() => right(1))
      const b = s.fork(() => right(2))
      return (yield* a) + (yield* b)
    }),
  group: () => scoped((s) => s.forkAll([() => right(1), () => right(2)])),
  release: () =>
    scoped((s) =>
      s.fork(async function* () {
        yield* acquire(
          () => 1,
          () => {},
        )
        return 3
      }),
    ),
  jam: () =>
    scoped(async function* (s) {
      return yield* s.fork(async function* () {
        yield* acquire(() => 1, { release: () => left('jam') })
        return 3
      })
    }),
}
const jobs = Object.entries(workloads)
if (process.argv.includes('--reverse')) jobs.reverse()
for (const [name, run] of jobs) {
  const expected =
    name === 'jam'
      ? left(cleanupFailed(['jam']))
      : name === 'group'
        ? right([1, 2])
        : right(3)
  assert.deepEqual(await run(), expected)
  await measure(name, 'work', run, async (iterations) => {
    let count = 0
    for (let i = 0; i < iterations; i++) {
      const result = await run()
      if (result._tag === 'Left') {
        if (
          result.error._tag === 'CleanupFailed' &&
          result.error.failures.length === 1 &&
          result.error.failures[0].cause === 'jam'
        )
          count--
      } else {
        const value = result.value
        count += Array.isArray(value) ? value[0] + value[1] : value
      }
    }
    assert.equal(count, iterations * (name === 'jam' ? -1 : 3))
  })
}

// Match the production cursor against the local control before changing
// its final await. Use the same probe inside the race and in isolation.
const modes = ['production', 'await', 'shared', 'skip', 'queued'] as const
function contestant(mode: (typeof modes)[number]) {
  return async function* (s: ScopeSignal) {
    if (mode === 'production') return yield* s.fork(() => right(1))
    return yield* cursor(s, mode)
  }
}

const thresholds = new Map<string, number[]>()
for (const mode of modes) {
  const run = () => scoped(contestant(mode))
  await measure(mode, 'cursor', run, async (iterations) => {
    let count = 0
    for (let i = 0; i < iterations; i++) {
      const result = await run()
      if (result._tag === 'Right') count += result.value
    }
    assert.equal(count, iterations)
  })
  const wins: number[] = []
  for (let delay = 0; delay <= 16; delay++) {
    const winner = await scoped((s) =>
      s.forkRace([
        contestant(mode),
        async () => {
          for (let i = 0; i < delay; i++) await Promise.resolve()
          return right(0)
        },
      ]),
    )
    assert.equal(winner._tag, 'Right')
    if (winner.value === 1) wins.push(delay)
  }
  thresholds.set(mode, wins)
  console.log(mode, 'wins with sibling delays', wins.join(','))
}
assert.deepEqual(thresholds.get('production'), thresholds.get('await'))
assert.deepEqual(thresholds.get('production'), thresholds.get('shared'))
assert.deepEqual(thresholds.get('production'), thresholds.get('queued'))
assert.notDeepEqual(thresholds.get('production'), thresholds.get('skip'))
