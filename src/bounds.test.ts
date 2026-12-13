import { once } from 'node:events'
/* oxlint-disable require-yield -- Exercise scoped bodies that only await or return. */
import { setImmediate as flush } from 'node:timers/promises'
import { afterEach, expect, expectTypeOf, it, vi } from 'vitest'

import {
  aborted,
  deadline,
  left,
  rejected,
  retry,
  right,
  suppressed,
  type Exit,
  type Timeout,
} from './index.ts'

async function advance(ms: number) {
  await flush()
  for (let i = 0; i < ms; i++) {
    vi.advanceTimersByTime(1)
    await flush()
  }
}

afterEach(() => {
  vi.useRealTimers()
})

it('expires before same-tick completion and joins asynchronous cleanup', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const events: string[] = []
  const job = deadline({ ms: 10 }, async function* ({ signal }) {
    yield* signal.acquire(
      () => 1,
      async () => {
        events.push('closing')
        await new Promise((resolve) => setTimeout(resolve, 5))
        events.push('closed')
        throw 'jam'
      },
    )
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(signal.reason).toEqual({ _tag: 'Timeout', ms: 10 })
    return 42
  })
  expectTypeOf(job).toEqualTypeOf<Promise<Exit<Timeout, number>>>()
  await advance(10)
  expect(events).toEqual(['closing'])
  await advance(5)
  expect(await job).toMatchObject({
    error: suppressed({ _tag: 'Timeout', ms: 10 }, [rejected('jam')]),
  })
  expect(events).toEqual(['closing', 'closed'])
})

it('allows earlier completion and clears the deadline', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const job = deadline({ ms: 10 }, async function* () {
    await new Promise((resolve) => setTimeout(resolve, 9))
    return 'done'
  })
  await advance(9)
  expect(await job).toEqual(right('done'))
  expect(vi.getTimerCount()).toBe(0)
})

it('distinguishes parent cancellation even with a timeout-shaped reason', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const request = new AbortController()
  const job = deadline(
    { ms: 10, signal: request.signal },
    async function* ({ signal }) {
      await once(signal, 'abort')
    },
  )
  request.abort({ _tag: 'Timeout', ms: 10 })
  expect(await job).toMatchObject({ error: aborted(request.signal.reason) })
  expect(vi.getTimerCount()).toBe(0)
  const expired = await deadline({ ms: 0 }, async function* () {
    throw 'started'
  })
  expect(expired).toMatchObject({ error: { _tag: 'Timeout', ms: 0 } })
})

const busy = left({ _tag: 'Busy' })
it('releases each attempt before opening a fresh scope', async () => {
  const owners = new Set<AbortSignal>()
  const events: string[] = []
  const job = retry(
    { attempts: 3, on: ['Busy'] },
    async function* ({ signal }) {
      owners.add(signal)
      yield* signal.acquire(
        () => events.push('open'),
        async () => {
          await Promise.resolve()
          events.push('close')
        },
      )
      if (owners.size < 3) return busy
      return 42
    },
  )
  expectTypeOf(job).toEqualTypeOf<Promise<Exit<typeof busy.error, 42>>>()
  expect(await job).toEqual(right(42))
  expect(events).toEqual(['open', 'close', 'open', 'close', 'open', 'close'])
})

it('keeps the last failure and never retries through a failed release', async () => {
  let calls = 0
  expect(
    await retry({ attempts: 2, on: ['Busy'] }, async function* () {
      return left({ _tag: 'Busy', attempt: ++calls })
    }),
  ).toMatchObject({ error: { _tag: 'Busy', attempt: 2 } })
  const result = await retry(
    { attempts: 3, on: ['Busy'] },
    async function* ({ signal }) {
      calls++
      yield* signal.acquire(
        () => 1,
        () => {
          throw 'broken'
        },
      )
      return busy
    },
  )
  expect(result).toMatchObject({
    error: suppressed(busy.error, [rejected('broken')]),
  })
  expect(calls).toBe(3)
})

it('cancels the backoff without another launch', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const request = new AbortController()
  let calls = 0
  const job = retry(
    { attempts: 3, on: ['Busy'], backoffMs: 100, signal: request.signal },
    async function* () {
      calls++
      return busy
    },
  )
  await advance(10)
  expect(vi.getTimerCount()).toBe(1)
  request.abort('stop')
  expect(await job).toMatchObject({ error: aborted('stop') })
  expect(calls).toBe(1)
  expect(vi.getTimerCount()).toBe(0)
})

it('ignores unselected errors and rejects unknown tags at compile time', async () => {
  let calls = 0
  const job = retry(
    // @ts-expect-error Busy is the only domain tag
    { attempts: 3, on: ['Other'] },
    async function* ({ signal }) {
      signal.throwIfAborted()
      calls++
      return busy
    },
  )
  expect(await job).toBe(busy)
  expect(calls).toBe(1)
})

it('bounds all attempts with one deadline and joins the active attempt', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const events: string[] = []
  const job = deadline({ ms: 15 }, async function* ({ signal }) {
    yield* signal.acquire(
      () => 1,
      () => {
        throw 'outer release'
      },
    )
    return yield* await retry(
      { signal, attempts: 3, on: ['Busy'], backoffMs: 10 },
      async function* ({ signal: child }) {
        yield* child.acquire(
          () => events.push('open'),
          () => {
            events.push('close')
            if (child.aborted) throw 'interrupted release'
          },
        )
        if (events.length > 1) await once(child, 'abort')
        return busy
      },
    )
  })
  await advance(15)
  expect(await job).toMatchObject({
    error: suppressed({ _tag: 'Timeout', ms: 15 }, [
      rejected('interrupted release'),
      rejected('outer release'),
    ]),
  })
  expect(events).toEqual(['open', 'close', 'open', 'close'])
  expect(vi.getTimerCount()).toBe(0)
})

it('validates budgets before starting work', async () => {
  const body = async function* () {
    throw 'started'
  }
  for (const outcome of [
    await deadline({ ms: -1 }, body),
    await retry({ attempts: 0, on: [] }, body),
    await retry({ attempts: 2, on: [], backoffMs: Infinity }, body),
  ]) {
    expect(outcome).toMatchObject({
      _tag: 'Left',
      error: { _tag: 'Rejected', cause: expect.any(RangeError) },
    })
  }
})

it('skips the entire factory for zero budgets and gives a cancelled parent priority', async () => {
  let calls = 0
  function factory() {
    calls++
    return (async function* () {
      return 1
    })()
  }
  expect(await deadline({ ms: 0 }, factory)).toMatchObject({
    error: { _tag: 'Timeout', ms: 0 },
  })
  expect(
    await deadline({ ms: 0, signal: AbortSignal.abort('stop') }, factory),
  ).toMatchObject({ error: aborted('stop') })
  expect(calls).toBe(0)
})

it('retires the deadline timer while release is still pending', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const closing = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const job = deadline({ ms: 1000 }, async function* ({ signal }) {
    return yield* signal.acquire(
      () => 1,
      async () => {
        closing.resolve()
        await gate.promise
      },
    )
  })
  await closing.promise
  expect(vi.getTimerCount()).toBe(0)
  gate.resolve()
  expect(await job).toEqual(right(1))
})
