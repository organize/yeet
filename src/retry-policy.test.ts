import { expect, expectTypeOf, it } from 'vitest'

import {
  aborted,
  acquire,
  cleanupFailed,
  left,
  rejected,
  retry,
  right,
  suppressed,
  type Exit,
  type Either,
  type Timeout,
  type ScopeSignal,
} from './index.ts'
import { schedule, type Controls } from './testing.ts'

const busy = left({ _tag: 'Busy', retryAfter: 3 })
const limited = left({ _tag: 'Limited', resetAt: 10 })

async function* refuse() {
  return yield* busy
}

async function timedCheckout({ signal, now }: Controls) {
  const events: string[] = []
  let calls = 0

  async function* charge() {
    yield* acquire(
      () => ++calls,
      (id) => {
        events.push(`close ${id}`)
      },
    )
    if (calls === 1) return yield* busy
    if (calls === 2) return yield* limited
    return 17
  }

  const result = await retry(charge, {
    attempts: 3,
    signal,
    on: {
      Busy: (error) => {
        expectTypeOf(error.retryAfter).toEqualTypeOf<3>()
        events.push(`busy at ${now()}`)
        return error.retryAfter
      },
      Limited: ({ resetAt }) => {
        expectTypeOf(resetAt).toEqualTypeOf<10>()
        events.push(`limited at ${now()}`)
        return { total: () => resetAt - now() }
      },
    },
  })
  expectTypeOf(result).toEqualTypeOf<
    Exit<typeof busy.error | typeof limited.error, number>
  >()
  return { result, events, elapsed: now() }
}

it('decides after cleanup and replays the two delays on the controlled clock', async () => {
  const run = await schedule(timedCheckout, { trace: true })
  expect(run._tag).toBe('Right')
  if (run._tag === 'Left') return
  expect(run.value.outcome).toEqual({
    result: right(17),
    elapsed: 10,
    events: ['close 1', 'busy at 0', 'close 2', 'limited at 3', 'close 3'],
  })
  expect(run.value.decisions.map((d) => d.selected)).toEqual([
    'backoff timer#1 at 3ms',
    'backoff timer#2 at 10ms',
  ])
  const replay = await schedule(timedCheckout, { replay: run.value })
  expect(replay).toMatchObject({ value: { outcome: run.value.outcome } })
})

it('infers both the inline signal and each matching error payload', async () => {
  let calls = 0
  const delays: number[] = []
  const answer = await retry(
    async function* (signal) {
      expectTypeOf(signal).toEqualTypeOf<ScopeSignal>()
      calls++
      if (calls === 1) return yield* busy
      if (calls === 2) return yield* limited
      return 42
    },
    {
      attempts: 3,
      on: {
        Busy: ({ retryAfter }) => {
          expectTypeOf(retryAfter).toEqualTypeOf<3>()
          delays.push(retryAfter)
          return 0
        },
        Limited: (error) => {
          expectTypeOf(error.resetAt).toEqualTypeOf<10>()
          delays.push(error.resetAt)
          return 0
        },
      },
    },
  )
  expectTypeOf(answer).toEqualTypeOf<
    Exit<typeof busy.error | typeof limited.error, 42>
  >()
  expect(answer).toEqual(right(42))
  expect(delays).toEqual([3, 10])
})

it('preserves the error and literal success from an inline fork', async () => {
  let busyNow = true
  const result = await retry(
    (signal) => signal.fork(() => (busyNow ? busy : right('ready'))),
    {
      attempts: 2,
      on: {
        Busy: (error) => {
          expectTypeOf(error.retryAfter).toEqualTypeOf<3>()
          busyNow = false
          return 0
        },
      },
    },
  )
  expectTypeOf(result).toEqualTypeOf<Exit<typeof busy.error, 'ready'>>()
  expect(result).toEqual(right('ready'))
})

it('skips the last attempt and never consults unrelated or inherited handlers', async () => {
  let decisions = 0
  const on = {
    Busy: () => {
      decisions++
      return 0
    },
  }
  expect(await retry(refuse, { attempts: 3, on })).toEqual(busy)
  expect(decisions).toBe(2)
  class Inherited {
    Busy() {
      decisions++
      return 0
    }
  }
  expect(await retry(refuse, { attempts: 2, on: new Inherited() })).toEqual(
    busy,
  )
  expect(decisions).toBe(2)
  expect(
    // @ts-expect-error Limited cannot escape this body
    await retry(refuse, { attempts: 2, on: { Limited: () => 0 } }),
  ).toEqual(busy)
})

it('preserves the veto on failed cleanup, including matching cleanup tags', async () => {
  let decisions = 0
  for (const refused of [false, true]) {
    const result = await retry(
      async function* () {
        yield* acquire(() => 1, { release: () => busy })
        if (refused) return yield* busy
        return 17
      },
      {
        attempts: 2,
        on: {
          Busy: () => {
            decisions++
            return 0
          },
        },
      },
    )
    expect(result).toEqual(
      left(
        refused
          ? suppressed(busy.error, [busy.error])
          : cleanupFailed([busy.error]),
      ),
    )
  }
  expect(decisions).toBe(0)
})

it('stops during a computed backoff without another launch', async () => {
  let calls = 0
  const result = await schedule(async ({ signal, abort, sleep }) => {
    const pending = retry(
      async function* () {
        calls++
        return yield* busy
      },
      { attempts: 2, signal, on: { Busy: (e) => e.retryAfter } },
    )
    await sleep(1)
    abort('gone')
    return pending
  })
  expect(result).toMatchObject({ value: { outcome: left(aborted('gone')) } })
  expect(calls).toBe(1)
})

it('returns invalid policies and callback defects as data', async () => {
  for (const delay of [-1, 0.5, Infinity, Number.NaN, 2147483648]) {
    const result = await retry(refuse, {
      attempts: 2,
      on: { Busy: () => delay },
    })
    expect(result).toMatchObject({
      error: { _tag: 'Rejected', cause: expect.any(RangeError) },
    })
  }
  const broken = await retry(refuse, {
    attempts: 2,
    on: {
      Busy: () => {
        throw 'offline'
      },
    },
  })
  expect(broken).toEqual(left(rejected('offline')))
  const asyncPolicy = await retry(
    refuse,
    // @ts-expect-error Async policies are invalid even for a rejected promise
    { attempts: 2, on: { Busy: () => Promise.reject('offline') } },
  )
  expect(asyncPolicy).toMatchObject({
    error: { _tag: 'Rejected', cause: expect.any(TypeError) },
  })
  const mixed = await retry(
    refuse,
    // @ts-expect-error The selected tag already supplies its own delay
    { attempts: 2, on: { Busy: () => 0 }, backoffMs: 1 },
  )
  expect(mixed).toMatchObject({
    error: { _tag: 'Rejected', cause: expect.any(TypeError) },
  })
})

it('keeps every payload for shared tags and narrows a multi-tag refusal', async () => {
  type Refusal =
    | { _tag: 'Busy' | 'Later'; delay: number }
    | { _tag: 'Busy'; resetAt: number }
  const decline = (): Refusal => ({ _tag: 'Busy', resetAt: 0 })
  const result = await retry(() => left(decline()), {
    attempts: 2,
    on: {
      Busy: (e) => {
        expectTypeOf(e._tag).toEqualTypeOf<'Busy'>()
        return 'delay' in e ? e.delay : e.resetAt
      },
      Later: (e) => {
        expectTypeOf(e._tag).toEqualTypeOf<'Later'>()
        return e.delay
      },
    },
  })
  expect(result).toEqual(left(decline()))
})

it('requires narrowing when another failure has an open string tag', async () => {
  type Failure = typeof busy.error | { _tag: string; note: string }
  const decline = (): Failure => ({ _tag: 'Busy', note: 'manual' })
  const result = await retry(() => left(decline()), {
    attempts: 2,
    on: {
      Busy: (e) => {
        expectTypeOf(e).not.toExtend<{ retryAfter: number }>()
        return 'retryAfter' in e ? e.retryAfter : 0
      },
    },
  })
  expect(result).toEqual(left(decline()))
})

it('checks extracted handlers against the inferred worker, including a timed attempt', async () => {
  const on = {
    Busy: (error: { retryAfter: number }) => error.retryAfter,
    Timeout: () => 0,
  }
  let calls = 0
  const result = await retry(
    async function* (signal) {
      expectTypeOf(signal).toEqualTypeOf<ScopeSignal>()
      if (++calls === 1) return yield* busy
      return 'ready'
    },
    { attempts: 2, attemptMs: 1000, on },
  )
  expectTypeOf(result).toEqualTypeOf<
    Exit<typeof busy.error | Timeout, 'ready'>
  >()
  expect(result).toEqual(right('ready'))
  expect(calls).toBe(2)
})

it('preserves direct and fork results with the same extracted policy', async () => {
  interface Policy {
    Busy: (error: { retryAfter: number }) => number
  }
  const on: Policy = { Busy: (error) => error.retryAfter }
  const direct = await retry((signal) => (signal.aborted ? busy : right(42)), {
    attempts: 2,
    on,
  })
  const fork = await retry((signal) => signal.fork(() => busy), {
    attempts: 1,
    on,
  })
  expectTypeOf(direct).toEqualTypeOf<Exit<typeof busy.error, 42>>()
  expectTypeOf(fork).toEqualTypeOf<Exit<typeof busy.error, never>>()
  expect(direct).toEqual(right(42))
  expect(fork).toEqual(busy)
})

it('rejects policies that require fields the worker cannot guarantee', async () => {
  const on = { Busy: (error: { delay: number }) => error.delay }
  async function check(opaque: Either<unknown, unknown>) {
    const result = await retry(
      async function* (signal) {
        if (signal.aborted) return yield* busy
        return 42
      },
      // @ts-expect-error Busy carries retryAfter, not delay
      { attempts: 2, on },
    )
    await retry((signal) => (signal.aborted ? busy : opaque), {
      attempts: 1,
      // @ts-expect-error an unknown failure cannot promise a delay
      on,
    })
    // @ts-expect-error a fork has the same payload constraints as its body
    await retry((signal) => signal.fork(() => busy), { attempts: 1, on })
    // @ts-expect-error The async handoff preserves the same Busy payload.
    await retry(async (signal) => signal.fork(() => busy), { attempts: 1, on })
    return result
  }
  expect(await check(right(1))).toEqual(right(42))
})
