import { it, expect } from 'vitest'

import { isLeft, outcomeTag } from './either.ts'
// oxlint-disable typescript/no-unnecessary-condition
import { type Either, scoped, left } from './index.ts'

type UsedAfterRelease = {
  readonly _tag: 'UsedAfterRelease'
  readonly worker: number
  readonly phase: 'teardown'
}

type Connection = {
  poisoned: boolean
}

type SweepRow = {
  readonly abort: 'N-1' | 'N' | 'N+1' | 'N+2'
  readonly opened: number
  readonly released: number
  readonly exposed: 'no' | 'yes'
}

type QueueOrder = 'abort-first' | 'operation-first'

const workerCount = 4

it('detects an early release with a poisoned connection control', async () => {
  const healthy = await runOwnershipScenario(false)
  const poisoned = await runOwnershipScenario(true)
  expect(outcomeTag(healthy.result)).toBe('LiveDemoDetected')
  expect(healthy.events.filter((e) => e.startsWith('teardown'))).toHaveLength(
    workerCount,
  )
  expect(healthy.events.at(-1)).toBe('release connection')
  expect(healthy.defects).toEqual([])
  expect(outcomeTag(poisoned.result)).toBe('Suppressed')
  expect(poisoned.defects.map((d) => d.worker)).toEqual([1, 2, 3])
})

it('releases once on both sides of the acquisition abort boundary', async () => {
  for (const order of ['abort-first', 'operation-first'] as const) {
    for (const offset of [-1, 0, 1, 2]) {
      expect(await runAcquisitionSweep(offset, order)).toMatchObject({
        opened: 1,
        released: 1,
      })
    }
  }
})
async function runOwnershipScenario(poisonBeforeClose: boolean): Promise<{
  readonly result: Either<unknown, unknown>
  readonly events: readonly string[]
  readonly defects: readonly UsedAfterRelease[]
  readonly started: number
}> {
  const allStarted = Promise.withResolvers<void>()
  const events: string[] = []
  const defects: UsedAfterRelease[] = []
  let started = 0

  const result = await scoped(async function* (signal) {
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
      async function* (worker, childScope) {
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
          return yield* left({
            _tag: 'LiveDemoDetected',
            action: 'close the pool while everybody is still holding the cable',
          })
        }

        await aborted(childScope)
        return `stopped:${worker}` as const
      },
    )

    const first = await completions.next()
    if (first.done) return yield* left({ _tag: 'NoCompletions' })
    if (poisonBeforeClose) connection.poisoned = true
    return yield* first.value.result
  })

  return { result, events, defects, started }
}

async function runAcquisitionSweep(
  offset: number,
  order: QueueOrder,
): Promise<SweepRow> {
  const openTicks = 4
  const controller = new AbortController()
  let opened = 0
  let released = 0
  let exposed = false
  let openedAfterAbort = false

  const startAbort = async () => {
    await microtasks(openTicks + offset)
    controller.abort({ _tag: 'SweepAbort', offset })
  }

  const startOperation = async () =>
    scoped(controller.signal, async function* (signal) {
      const resource = yield* signal.acquire(
        async () => {
          await microtasks(openTicks)
          openedAfterAbort = controller.signal.aborted
          opened++
          return { id: opened }
        },
        () => {
          released++
        },
      )
      if (openedAfterAbort || released !== 0)
        throw new Error('Exposed an unavailable resource')
      exposed = true
      return resource
    })

  const abort = order === 'abort-first' ? startAbort() : undefined
  const outcome = startOperation()
  const queuedAbort = abort ?? startAbort()

  const [settled] = await Promise.all([outcome, queuedAbort])
  if (order === 'abort-first' && !isLeft(settled)) {
    throw new Error(`abort ${formatOffset(offset)} lost the acquisition race`)
  }

  return {
    abort: formatOffset(offset),
    opened,
    released,
    exposed: exposed ? 'yes' : 'no',
  }
}

function formatOffset(offset: number): SweepRow['abort'] {
  if (offset === -1) return 'N-1'
  if (offset === 0) return 'N'
  if (offset === 1) return 'N+1'
  return 'N+2'
}

async function microtasks(count: number): Promise<void> {
  for (let index = 0; index < count; index++) await Promise.resolve()
}

async function aborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return
  await new Promise<void>((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true })
  })
}
