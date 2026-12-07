import { describe, expect, it } from 'vitest'

import { either } from './combinators.ts'
import { type Either, isLeft } from './either.ts'

type UsedAfterRelease = {
  readonly _tag: 'UsedAfterRelease'
  readonly worker: number
  readonly phase: 'teardown'
}

type Connection = {
  poisoned: boolean
}

describe('scoped resource ordering', () => {
  it('awaits forkEach child teardown before releasing an outer resource', async () => {
    const { result, events, defects } = await runOwnershipScenario(false)

    expectLeft(result, { _tag: 'LiveDemoDetected' })
    expect(defects).toEqual([])
    expect(events).toHaveLength(5)
    expect(events.at(-1)).toBe('release connection')
    expect(new Set(events.slice(0, -1))).toEqual(
      new Set(
        Array.from({ length: 4 }, (_, worker) => `teardown worker:${worker}`),
      ),
    )
  })

  it('retains a tagged use-after-release cleanup defect in the memo', async () => {
    const { result, defects } = await runOwnershipScenario(true)

    expect(defects).toEqual([
      { _tag: 'UsedAfterRelease', worker: 1, phase: 'teardown' },
      { _tag: 'UsedAfterRelease', worker: 2, phase: 'teardown' },
      { _tag: 'UsedAfterRelease', worker: 3, phase: 'teardown' },
    ])
    expectLeft(result, {
      _tag: 'Suppressed',
      error: { _tag: 'LiveDemoDetected' },
      suppressed: defects.map((cause) => ({ _tag: 'Rejected', cause })),
    })
  })

  it.each(['pending', 'resolved', 'exposed'] as const)(
    'releases the resource once when aborted at the %s stage',
    async (stage) => {
      const controller = new AbortController()
      const started = deferred<void>()
      const opened = deferred<number>()
      const exposed = deferred<void>()
      const released: number[] = []
      let received = false

      const outcome = either(controller.signal, async function* ({ signal }) {
        const value = yield* signal.acquire(
          // Return the controlled promise itself so its resolution sets the boundary.
          // oxlint-disable-next-line typescript/promise-function-async
          () => {
            started.resolve()
            return opened.promise
          },
          (resource) => {
            released.push(resource)
          },
        )
        received = true
        exposed.resolve()
        await aborted(signal)
        return value
      })

      await started.promise
      if (stage === 'pending') controller.abort(stage)
      opened.resolve(42)
      if (stage === 'exposed') await exposed.promise
      if (stage !== 'pending') controller.abort(stage)
      await outcome

      expect(received).toBe(stage === 'exposed')
      expect(released).toEqual([42])
    },
  )
})

async function runOwnershipScenario(poisonBeforeClose: boolean): Promise<{
  readonly result: Either<unknown, unknown>
  readonly events: readonly string[]
  readonly defects: readonly UsedAfterRelease[]
}> {
  const workerCount = 4
  const allStarted = deferred<void>()
  const events: string[] = []
  const defects: UsedAfterRelease[] = []
  let started = 0

  const result = await either(async function* ({ signal }) {
    const connection = yield* signal.acquire(
      (): Connection => ({ poisoned: false }),
      (resource) => {
        resource.poisoned = true
        events.push('release connection')
      },
    )

    const completions = signal.forkEach(
      Array.from({ length: workerCount }, (_, worker) => worker),
      { concurrency: workerCount },
      async (worker, child) =>
        await either(child, async function* ({ raise, signal: childScope }) {
          yield* childScope.acquire(
            () => worker,
            () => {
              events.push(`teardown worker:${worker}`)
              if (!connection.poisoned) return

              const defect = {
                _tag: 'UsedAfterRelease',
                worker,
                phase: 'teardown',
              } satisfies UsedAfterRelease
              defects.push(defect)
              throw defect
            },
          )

          started++
          if (started === workerCount) allStarted.resolve()
          await allStarted.promise

          if (worker === 0) {
            return raise({ _tag: 'LiveDemoDetected' as const })
          }

          await aborted(childScope)
          return `stopped:${worker}` as const
        }),
    )

    const first = await completions.next()
    if (first.done) return 'NoCompletions' as const
    if (poisonBeforeClose) connection.poisoned = true
    return yield* first.value.result
  })

  return { result, events, defects }
}

async function aborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return
  await new Promise<void>((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true })
  })
}

function deferred<T>(): {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
} {
  const { promise, resolve } = Promise.withResolvers<T>()
  return { promise, resolve }
}

function expectLeft<E>(result: Either<E, unknown>, error: E): void {
  expect(isLeft(result)).toBe(true)
  if (isLeft(result)) expect(result.error).toEqual(error)
}
