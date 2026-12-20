import { getEventListeners } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { expect, expectTypeOf, it } from 'vitest'

import { untilAborted } from '../examples/until-aborted.mts'
import { createTrace } from './diagnostics.ts'
import {
  aborted,
  attempt,
  capture,
  left,
  rejected,
  resource,
  retry,
  right,
  scoped,
  suppressed,
  type ScopeSignal,
  type Exit,
} from './index.ts'
import { schedule } from './testing.ts'

it('waits for shutdown exactly once, including a signal already stopped', async () => {
  const parent = new AbortController()
  const pending = untilAborted(parent.signal)
  expect(getEventListeners(parent.signal, 'abort')).toHaveLength(1)
  parent.abort('stop')
  await pending
  await untilAborted(parent.signal)
  expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0)
})

it.each([
  'body',
  'generator',
  'task',
  'attempt',
  'capture',
  'worker',
  'spawn',
  'race',
  'first',
  'broadcast',
  'captured opener',
  'builder',
  'nested acquisition',
  'joined child',
] as const)(
  'joins %s and keeps only independent late rejections',
  async (boundary) => {
    for (const mode of [
      'timer',
      'echo',
      'defect',
      'unrelated abort',
    ] as const) {
      const parent = new AbortController()
      const reason = { stop: true }
      const defect =
        mode === 'unrelated abort'
          ? Object.assign(new Error('other', { cause: { stop: true } }), {
              name: 'AbortError',
            })
          : new Error('broken')
      const events: string[] = []
      async function work(signal: AbortSignal) {
        const pending = sleep(3000, 42, { signal })
        parent.abort(reason)
        try {
          return right(await pending)
        } catch (cause) {
          if (mode === 'timer') throw cause
          if (mode === 'echo') throw signal.reason
          throw defect
        } finally {
          await Promise.resolve()
          events.push('joined')
        }
      }
      const result = await scoped(parent.signal, async function* (s) {
        yield* s.acquire(
          () => 1,
          () => {
            events.push('released')
          },
        )
        switch (boundary) {
          case 'body':
            return yield* await work(s)
          case 'generator':
            return yield* s.fork(async function* (child) {
              return yield* await work(child)
            })
          case 'task':
            return yield* s.fork(work)
          case 'attempt':
            return yield* attempt(() => work(s))
          case 'capture':
            return yield* capture(work(s))
          case 'captured opener':
            return yield* s.acquire(
              () => capture(work(s)),
              () => {},
            )
          case 'builder':
            return yield* s.acquire(
              resource.scoped(async function* (owner) {
                return yield* attempt(() => work(owner))
              }),
            )
          case 'nested acquisition':
            return yield* s.acquire(
              resource.scoped(async function* (owner) {
                return yield* owner.acquire(work, () => {})
              }),
            )
          case 'joined child':
            return yield* s.acquire(
              resource.scoped(async function* (owner) {
                return yield* owner.fork(work)
              }),
            )
          case 'worker':
            for await (const { result } of s.forkEach(
              [0],
              { concurrency: 1 },
              (_, child) => work(child),
            ))
              return yield* result
            return
          case 'spawn':
            yield* s.spawn(work)
            return
          case 'race':
            return yield* s.forkRace([work])
          case 'first':
            return yield* s.forkFirst([work])
          case 'broadcast':
            yield* s.broadcast(
              async function* () {
                yield 1
              },
              { reader: (_, child) => work(child) },
              { maxLag: 1 },
            )
            return
        }
      })
      expect(events).toEqual(['joined', 'released'])
      expect(result).toEqual(
        left(
          mode === 'timer' || mode === 'echo'
            ? aborted(reason)
            : suppressed(aborted(reason), [rejected(defect)]),
        ),
      )
      expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0)
    }
  },
)

it('skips a retry timer if cancellation arrives while announcing the backoff', async () => {
  const run = await schedule(async ({ signal, abort, now }) => {
    const trace = createTrace({
      signal,
      onEvent(event) {
        if (event.kind === 'backoff' && event.phase === 'start') abort('stop')
      },
    })
    const exit = await retry(
      { signal: trace.signal, attempts: 2, on: ['Busy'], backoffMs: 80 },
      async function* () {
        return yield* left({ _tag: 'Busy' })
      },
    )
    return { exit, time: now(), pending: trace.pending() }
  })
  expect(run).toMatchObject({
    value: {
      decisions: [],
      outcome: { exit: left(aborted('stop')), time: 0, pending: [] },
    },
  })
})

it('removes listeners on normal wake, interruption and pre-cancelled waits', async () => {
  const run = await schedule(async ({ sleep, now }) => {
    const parent = new AbortController()
    const { signal } = parent
    const listeners = () => getEventListeners(signal, 'abort').length
    await sleep(1, signal)
    const normal = listeners()
    const pending = sleep(100, signal)
    parent.abort()
    await pending
    const interrupted = listeners()
    await sleep(200, signal)
    return [normal, interrupted, listeners(), now()]
  })
  expect(run).toMatchObject({ value: { outcome: [0, 0, 0, 1] } })
})

it('keeps ordinary native waits free of domain errors', async () => {
  async function* read(signal: ScopeSignal) {
    return yield* attempt(sleep(0, 1, { signal }))
  }
  const result = await scoped(read)
  expectTypeOf(result).toEqualTypeOf<Exit<never, number>>()
  expect(result).toEqual(right(1))
})
