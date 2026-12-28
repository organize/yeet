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

it('renews the attempt budget after cleanup and backoff', async () => {
  const events: string[] = []
  const report = await run(async ({ signal, now, sleep }) => {
    let calls = 0
    const result = await retry(
      async function* (child) {
        events.push(`start ${now()}`)
        yield* acquire(
          () => ++calls,
          async () => {
            await sleep(2)
            events.push(`close ${now()}`)
          },
        )
        if (calls === 1) {
          await sleep(5)
          expect(child.reason).toEqual({ _tag: 'Timeout', ms: 5 })
        }
        return 42
      },
      {
        signal,
        attempts: 2,
        attemptMs: { total: () => 5 },
        on: {
          Timeout: (e) => {
            expectTypeOf(e).toMatchTypeOf<Timeout>()
            events.push(`wait ${now()}`)
            return 3
          },
        },
      },
    )
    expectTypeOf(result).toEqualTypeOf<Exit<Timeout, 42>>()
    return result
  })
  expect(report.outcome).toEqual(right(42))
  expect(events).toEqual([
    'start 0',
    'close 7',
    'wait 7',
    'start 10',
    'close 12',
  ])
})

it('keeps the parent deadline outside attempts and backoff', async () => {
  let starts = 0
  const report = await run(({ signal, sleep }) =>
    deadline({ signal, ms: 8 }, (parent) =>
      retry(
        async () => {
          starts++
          await sleep(5)
          return right('late')
        },
        {
          signal: parent,
          attempts: 3,
          attemptMs: 5,
          on: ['Timeout'],
          backoffMs: 10,
        },
      ),
    ),
  )
  expect(report.outcome).toEqual(left({ _tag: 'Timeout', ms: 8 }))
  expect(starts).toBe(1)
})

it('stops retry when a timed out attempt also fails to release', async () => {
  let starts = 0
  const report = await run(({ signal, sleep }) =>
    retry(
      async function* () {
        yield* acquire(() => ++starts, { release: () => left('Jam') })
        await sleep(4)
        return 1
      },
      { signal, attempts: 2, attemptMs: 4, on: ['Timeout'] },
    ),
  )
  expectTypeOf(report.outcome).toEqualTypeOf<Exit<Timeout, 1, 'Jam'>>()
  expect(report.outcome).toEqual(
    left(suppressed({ _tag: 'Timeout', ms: 4 }, ['Jam'])),
  )
  expect(starts).toBe(1)
})

it('validates attempt budgets once and never enters a zero-budget body', async () => {
  let starts = 0
  let waits = 0
  let reads = 0
  const work = () => right(++starts)
  const result = await retry(work, {
    attempts: 2,
    attemptMs: {
      total() {
        reads++
        return 0
      },
    },
    on: {
      Timeout: ({ ms }) => {
        waits++
        return ms
      },
    },
  })
  expectTypeOf(result).toEqualTypeOf<Exit<Timeout, number>>()
  expect(result).toEqual(left({ _tag: 'Timeout', ms: 0 }))
  expect([reads, waits]).toEqual([1, 1])
  for (const ms of [-1, Infinity, 1.5]) {
    expect(
      await retry(work, { attempts: 2, attemptMs: ms, on: ['Timeout'] }),
    ).toMatchObject({
      error: { _tag: 'Rejected', cause: expect.any(RangeError) },
    })
  }
  expect(
    await retry(work, {
      signal: AbortSignal.abort('stop'),
      attempts: 2,
      attemptMs: 0,
      on: ['Timeout'],
    }),
  ).toEqual(left(aborted('stop')))
  expect(starts).toBe(0)
  // @ts-expect-error no attempt budget and no Timeout from the body
  await retry(work, { attempts: 1, on: ['Timeout'] })
})

it('keeps an optional attempt budget visible and only retries listed errors', async () => {
  let starts = 0
  function read(attemptMs: number | undefined) {
    return retry(
      () => {
        starts++
        return left({ _tag: 'Busy' })
      },
      { attempts: 2, attemptMs, on: ['Busy'] },
    )
  }
  expectTypeOf(read).returns.toEqualTypeOf<
    DelegablePromise<Exit<Timeout | { readonly _tag: 'Busy' }, never>>
  >()
  expect(await read(0)).toEqual(left({ _tag: 'Timeout', ms: 0 }))
  expect(starts).toBe(0)
  expect(await read(undefined)).toEqual(left({ _tag: 'Busy' }))
  expect(starts).toBe(2)
})
