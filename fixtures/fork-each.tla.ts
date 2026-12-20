import type { Scope } from '../src/scope.ts'

// Run with tla 0.0.23. The host AbortSignal is outside the checker.
// Keep the real worker pool and model its owner's synchronous task launch.
// The full scoped equivalent lives in src/ownership-laws.test.ts.
import { right } from '../src/either.ts'
import { forkEach } from '../src/scope-workers.ts'

type Point = 'factory' | 'pull' | 'done' | 'value' | 'worker' | 'outside'

let trial = 'initial'
let sourceCloses = 0
let overlap = false
let latePull = false
let lateWorker = false
let missedAbort = false
let orphanPull = false
let orphanWorker = false
let finished = false

export async function read(point: Point) {
  if (trial !== 'initial') return
  trial = point
  const gate = Promise.withResolvers<void>()
  let pulling = false
  let working = false
  let aborted = false
  let closing: Promise<void> | undefined

  const owner = {
    trackReader() {
      return true
    },
    untrackReader() {},
    currentFailure() {
      return undefined
    },
    startScopedTask(task: () => Promise<unknown>) {
      const scope = {
        abort() {
          aborted = true
        },
      }
      return { scope, promise: task() }
    },
  } as unknown as Scope

  function stop() {
    closing = workers.return!().then(() => {
      orphanPull = pulling
      orphanWorker = working
      finished = true
    })
  }

  const source: AsyncIterable<number> = {
    [Symbol.asyncIterator]() {
      if (point === 'factory') stop()
      return {
        async next() {
          latePull = closing !== undefined
          pulling = true
          if (point === 'pull' || point === 'factory') {
            if (point === 'pull') stop()
            await gate.promise
          }
          pulling = false
          return {
            get done() {
              if (point === 'done') stop()
              return false as const
            },
            get value() {
              if (point === 'value') stop()
              return 1
            },
          }
        },
        async return() {
          sourceCloses++
          overlap = pulling
          return { done: true, value: undefined }
        },
      }
    },
  }
  const workers = forkEach(owner, source, { concurrency: 1 }, async () => {
    lateWorker = closing !== undefined
    working = true
    if (point === 'worker') stop()
    await gate.promise
    working = false
    return right(1)
  })
  const first = workers.next()
  // Give the external control a turn after launch. Hold the gate long
  // enough to observe a premature close, then require actual teardown.
  for (let turn = 0; turn < 6; turn++) await Promise.resolve()
  if (point === 'outside') stop()
  for (let turn = 0; turn < 18; turn++) await Promise.resolve()
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- callbacks update both flags.
  missedAbort = working && !aborted
  gate.resolve()
  await closing
  await first
}

export function noPullAfterStop() {
  return !latePull
}
export function serializedClose() {
  return !overlap
}
export function sourceReturned() {
  return trial === 'initial' || (finished && sourceCloses === 1)
}
export function noOrphanPull() {
  return !orphanPull
}
export function noWorkerAfterStop() {
  return !lateWorker
}
export function abortEveryWorker() {
  return !missedAbort
}
export function noOrphanWorker() {
  return !orphanWorker
}
