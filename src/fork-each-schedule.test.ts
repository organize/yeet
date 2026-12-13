import * as fc from 'fast-check'
import { setImmediate } from 'node:timers/promises'
import { expect, it } from 'vitest'

import { aborted, rejected, type Rejected, type ScopeSignal } from './async.ts'
import { scoped } from './combinators.ts'
import { right } from './either.ts'
import { checkProperty } from './property.test-helper.ts'

type Gate = (label: string) => Promise<void>

// Begin the race only once the final pull is pending and every worker owns its resource.
async function exerciseRace(
  gate: Gate,
  releaseFails: readonly boolean[],
  closeFails: boolean,
  reenterClose = false,
  nested = false,
) {
  const parent = new AbortController()
  const held = releaseFails.map(() => Promise.withResolvers<void>())
  const pulling = Promise.withResolvers<void>()
  const ready = Promise.all([
    pulling.promise,
    ...held.map(async (resource) => await resource.promise),
  ])
  const trace: string[] = []
  let reclose: (() => Promise<unknown>) | undefined
  let reclosed: Promise<unknown> | undefined
  let index = 0

  const source: AsyncIterable<number> = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          if (index < held.length) return { done: false, value: index++ }
          pulling.resolve()
          await ready
          await gate('pull failure')
          trace.push('pull failure')
          throw 'source'
        },
        async return() {
          await gate('start close')
          trace.push('start close')
          await gate('finish close')
          trace.push('finish close')
          if (closeFails) throw 'close'
          return { done: true, value: undefined }
        },
      }
    },
  }

  async function* work(id: number, worker: ScopeSignal) {
    yield* worker.acquire(
      () => right(id),
      async () => {
        await gate(`start release ${id}`)
        trace.push(`start release ${id}`)
        await gate(`finish release ${id}`)
        trace.push(`finish release ${id}`)
        if (releaseFails[id]) throw `release ${id}`
      },
    )
    const stopped = Promise.withResolvers<void>()
    worker.addEventListener(
      'abort',
      () => {
        if (id === 0 && reenterClose) reclosed = reclose?.()
        stopped.resolve()
      },
      { once: true },
    )
    held[id]!.resolve()
    await stopped.promise
    return id
  }

  const outcome = scoped(parent.signal, async function* ({ signal }) {
    const iterator = signal.forkEach(
      source,
      { concurrency: held.length + 1 },
      nested
        ? async (id, child) => scoped(child, ({ signal }) => work(id, signal))
        : work,
    )
    reclose = async () => await iterator.return!()
    for await (const item of iterator) {
      yield* item.result
    }
    return 'done'
  }).then((result) => {
    trace.push('settled')
    return result
  })
  await ready
  await gate('parent abort')
  trace.push('parent abort')
  parent.abort('parent')
  const result = await outcome
  if (reenterClose) {
    expect(reclosed).toBeDefined()
    await reclosed
  }
  const sourceFirst =
    trace.indexOf('pull failure') < trace.indexOf('parent abort')
  const primary = sourceFirst ? rejected('source') : aborted('parent')
  const cleanup: Rejected[] = releaseFails.flatMap((fails, id) =>
    fails ? [rejected(`release ${id}`)] : [],
  )
  if (!sourceFirst) cleanup.push(rejected('source'))
  if (closeFails) cleanup.push(rejected('close'))
  expect(result, trace.join(', ')).toMatchObject({
    _tag: 'Left',
    error: cleanup.length
      ? { _tag: 'Suppressed', error: primary, suppressed: cleanup }
      : primary,
  })
  const completed = trace.slice(0, trace.indexOf('settled'))
  const cleanupEvents = [
    'start close',
    'finish close',
    ...releaseFails.flatMap((_, id) => [
      `start release ${id}`,
      `finish release ${id}`,
    ]),
  ]
  expect(
    completed.filter((event) => cleanupEvents.includes(event)).sort(),
  ).toEqual(cleanupEvents.sort())
}

// Enumerate only enabled events: cancellation can release a worker while the pull is pending.
function* smallSchedules(prefix: string[] = []): Generator<string[]> {
  const pulled = prefix.includes('pull failure')
  const cancelled = prefix.includes('parent abort')
  const enabled = ['pull failure', 'parent abort']
  if (pulled || cancelled) enabled.push('start release 0')
  if (pulled) enabled.push('start close')
  if (prefix.includes('start release 0')) enabled.push('finish release 0')
  if (prefix.includes('start close')) enabled.push('finish close')
  if (prefix.length === 6) yield prefix
  for (const event of enabled) {
    if (!prefix.includes(event)) yield* smallSchedules([...prefix, event])
  }
}

it.each([false, true])(
  'joins cleanup in every one-worker schedule (nested scope: %s)',
  async (nested) => {
    for (const schedule of smallSchedules()) {
      const pending = new Map<string, () => void>()
      await Promise.all([
        exerciseRace(
          async (label) => {
            expect(pending.has(label)).toBe(false)
            await new Promise<void>((resolve) => pending.set(label, resolve))
          },
          [true],
          true,
          true,
          nested,
        ),
        driveSchedule(),
      ])

      async function driveSchedule() {
        for (const label of schedule) {
          // Drain promise continuations before checking the next enabled operation.
          await setImmediate()
          const release = pending.get(label)
          expect(release, schedule.join(', ')).toBeDefined()
          pending.delete(label)
          release!()
        }
      }
    }
  },
)

const scheduledTeardown = fc.asyncProperty(
  fc.scheduler(),
  fc.array(fc.boolean(), { minLength: 2, maxLength: 5 }),
  fc.boolean(),
  fc.boolean(),
  async (scheduler, releaseFails, closeFails, reenterClose) => {
    await scheduler.waitFor(
      exerciseRace(
        async (label) => await scheduler.schedule(Promise.resolve(), label),
        releaseFails,
        closeFails,
        reenterClose,
      ),
    )
  },
)

it('replays the minimized reentrant source-close race', async () => {
  await checkProperty('fork-each-regression', scheduledTeardown, {
    seed: -1573119101,
    path: '0:0:0',
  })
})

it('preserves primary and suppressed errors across scheduled worker and source teardown', async () => {
  await checkProperty('fork-each', scheduledTeardown)
})
