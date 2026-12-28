import { once } from 'node:events'
/* oxlint-disable require-yield -- Exercise scoped bodies that only await or return. */
import { expect, expectTypeOf, it } from 'vitest'

import {
  acquire,
  aborted,
  deadline,
  left,
  rejected,
  retry,
  right,
  suppressed,
  type DelegablePromise,
  type Exit,
  type Timeout,
} from './index.ts'
import { schedule, type Scenario } from './testing.ts'

async function run<T>(scenario: Scenario<T>) {
  const result = await schedule(scenario)
  if (result._tag === 'Left') throw new Error(JSON.stringify(result.error))
  return result.value
}

it('expires before same-tick completion and joins asynchronous cleanup', async () => {
  const events: string[] = []
  const runResult = await run(async ({ signal: parent, sleep, now }) => {
    const job = deadline({ ms: 10, signal: parent }, async function* (signal) {
      yield* acquire(
        () => 1,
        async () => {
          events.push('closing')
          expect(now()).toBe(10)
          await sleep(5)
          expect(now()).toBe(15)
          events.push('closed')
          throw 'jam'
        },
      )
      await sleep(10)
      expect(signal.reason).toEqual({ _tag: 'Timeout', ms: 10 })
      return 42
    })
    expectTypeOf(job).toEqualTypeOf<DelegablePromise<Exit<Timeout, 42>>>()
    return job
  })
  expect(runResult.outcome).toMatchObject({
    error: suppressed({ _tag: 'Timeout', ms: 10 }, [rejected('jam')]),
  })
  expect(events).toEqual(['closing', 'closed'])
})

it('allows earlier completion and clears the deadline', async () => {
  const { outcome, decisions } = await run(async ({ signal, sleep }) =>
    deadline({ ms: 10, signal }, async function* () {
      await sleep(9)
      return 'done'
    }),
  )
  expect(outcome).toEqual(right('done'))
  expect(decisions).toHaveLength(1)
})

it('distinguishes parent cancellation even with a timeout-shaped reason', async () => {
  const { outcome, decisions } = await run(async ({ signal, abort }) => {
    const job = deadline({ ms: 10, signal }, async function* (child) {
      await once(child, 'abort')
    })
    abort({ _tag: 'Timeout', ms: 10 })
    return job
  })
  expect(outcome).toMatchObject({ error: aborted({ _tag: 'Timeout', ms: 10 }) })
  expect(decisions).toEqual([])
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
    async function* (signal) {
      owners.add(signal)
      yield* acquire(
        () => events.push('open'),
        async () => {
          await Promise.resolve()
          events.push('close')
        },
      )
      if (owners.size < 3) return yield* busy
      return 42 as const
    },
    { attempts: 3, on: ['Busy'] },
  )
  expectTypeOf(job).toEqualTypeOf<
    DelegablePromise<Exit<typeof busy.error, 42>>
  >()
  expect(await job).toEqual(right(42))
  expect(events).toEqual(['open', 'close', 'open', 'close', 'open', 'close'])
})

it('keeps the last failure and never retries through a failed release', async () => {
  let calls = 0
  expect(
    await retry(
      async function* () {
        return yield* left({ _tag: 'Busy', attempt: ++calls })
      },
      { attempts: 2, on: ['Busy'] },
    ),
  ).toMatchObject({ error: { _tag: 'Busy', attempt: 2 } })
  const result = await retry(
    async function* () {
      calls++
      yield* acquire(
        () => 1,
        () => {
          throw 'broken'
        },
      )
      return yield* busy
    },
    { attempts: 3, on: ['Busy'] },
  )
  expect(result).toMatchObject({
    error: suppressed(busy.error, [rejected('broken')]),
  })
  expect(calls).toBe(3)
})

it('cancels the backoff without another launch', async () => {
  let calls = 0
  const { outcome, decisions } = await run(async ({ signal, sleep, abort }) => {
    const job = retry(
      async function* () {
        calls++
        return yield* busy
      },
      { attempts: 3, on: ['Busy'], backoffMs: 100, signal },
    )
    await sleep(10)
    abort('stop')
    return job
  })
  expect(outcome).toMatchObject({ error: aborted('stop') })
  expect(calls).toBe(1)
  expect(decisions).toHaveLength(1)
})

it('ignores unselected errors and rejects unknown tags at compile time', async () => {
  let calls = 0
  const job = retry(
    async function* (signal) {
      signal.throwIfAborted()
      calls++
      return yield* busy
    },
    // @ts-expect-error Busy is the only domain tag
    { attempts: 3, on: ['Other'] },
  )
  expect(await job).toBe(busy)
  expect(calls).toBe(1)
})

it('bounds all attempts with one deadline and joins the active attempt', async () => {
  const events: string[] = []
  const { outcome, decisions } = await run(async ({ signal: parent }) =>
    deadline({ ms: 15, signal: parent }, async function* (signal) {
      yield* acquire(
        () => 1,
        () => {
          throw 'outer release'
        },
      )
      return yield* await retry(
        async function* (child) {
          yield* acquire(
            () => events.push('open'),
            () => {
              events.push('close')
              if (child.aborted) throw 'interrupted release'
            },
          )
          if (events.length > 1) await once(child, 'abort')
          return yield* busy
        },
        { signal, attempts: 3, on: ['Busy'], backoffMs: 10 },
      )
    }),
  )
  expect(outcome).toMatchObject({
    error: suppressed({ _tag: 'Timeout', ms: 15 }, [
      rejected('interrupted release'),
      rejected('outer release'),
    ]),
  })
  expect(events).toEqual(['open', 'close', 'open', 'close'])
  expect(decisions).toHaveLength(2)
})

it('validates budgets before starting work', async () => {
  const body = async function* () {
    throw 'started'
  }
  for (const outcome of [
    await deadline({ ms: -1 }, body),
    await retry(body, { attempts: 0, on: [] }),
    await retry(body, { attempts: 2, on: [], backoffMs: Infinity }),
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
  const { outcome, decisions } = await run(async ({ signal: parent, sleep }) =>
    deadline({ ms: 1000, signal: parent }, async function* () {
      return yield* acquire(
        () => 1,
        async () => {
          await sleep(2000)
        },
      )
    }),
  )
  expect(decisions).toHaveLength(1)
  expect(outcome).toEqual(right(1))
})

it('still expires and retries with native timers outside a scheduled run', async () => {
  const expired = await deadline({ ms: 1 }, async function* (signal) {
    await once(signal, 'abort')
  })
  expect(expired).toEqual(left({ _tag: 'Timeout', ms: 1 }))
  let attempts = 0
  const result = await retry(
    async function* () {
      if (++attempts === 1) return yield* busy
      return 42
    },
    { attempts: 2, on: ['Busy'], backoffMs: 1 },
  )
  expect(result).toEqual(right(42))
})
