import { expect, expectTypeOf, it } from 'vitest'

import {
  aborted,
  acquire,
  cleanupFailed,
  deadline,
  left,
  recover,
  rejected,
  retry,
  right,
  scoped,
  suppressed,
  type Exit,
  type Either,
  type Timeout,
  type ScopeSignal,
  type Fork,
} from './index.ts'
import { schedule } from './testing.ts'

type Busy = { _tag: 'Busy'; delay: number }
async function load(signal: AbortSignal): Promise<Either<Busy, 17>> {
  return signal.aborted ? left({ _tag: 'Busy', delay: 3 }) : right(17)
}

it('keeps both channels through a plain helper, recovery and a nested budget', async () => {
  const direct = await scoped(load)
  expectTypeOf(direct).toEqualTypeOf<Exit<Busy, 17>>()
  expect(direct).toEqual(right(17))

  const cached = await scoped((s) => recover(load(s), { Busy: () => right(3) }))
  expectTypeOf(cached).toEqualTypeOf<Exit<never, 17 | 3>>()
  expect(cached).toEqual(direct)

  const timed = await deadline({ ms: 1000 }, (signal) =>
    retry((child) => load(child), {
      signal,
      attempts: 2,
      on: { Busy: ({ delay }) => delay },
    }),
  )
  expectTypeOf(timed).toEqualTypeOf<Exit<Busy | Timeout, 17>>()
  expect(timed).toEqual(direct)
})

it('preserves direct refusals and awaits successful payloads', async () => {
  const success = await scoped(() => right('ok'))
  expectTypeOf(success).toEqualTypeOf<Exit<never, 'ok'>>()
  expect(success).toEqual(right('ok'))
  const missing = left('missing')
  const failure = await scoped(() => missing)
  expectTypeOf(failure).toEqualTypeOf<Exit<'missing', never>>()
  expect(failure).toBe(missing)
  const promised = await scoped(() => right(Promise.resolve(1)))
  expectTypeOf(promised).toEqualTypeOf<Exit<never, number>>()
  expect(promised).toEqual(right(1))
  expect(await scoped(() => right(Promise.reject('offline')))).toEqual(
    left(rejected('offline')),
  )
  expect(await scoped(() => Promise.reject('closed'))).toEqual(
    left(rejected('closed')),
  )
})

it('preserves cleanup from a helper that finishes after cancellation', async () => {
  const parent = new AbortController()
  const pending = Promise.withResolvers<Either<Busy, number>>()
  const result = scoped(parent.signal, () => pending.promise)
  parent.abort('gone')
  pending.resolve(left({ _tag: 'Busy', delay: 1 }))
  expect(await result).toEqual(left(aborted('gone')))

  const caller = new AbortController()
  const closing = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const job = scoped(caller.signal, (s) =>
    scoped(s, async function* () {
      yield* acquire(() => 'printer', {
        async release() {
          closing.resolve()
          await gate.promise
          return left('Jam')
        },
      })
      return 17
    }),
  )
  await closing.promise
  caller.abort('gone')
  gate.resolve()
  expect(await job).toEqual(
    left(suppressed(aborted('gone'), [rejected('Jam')])),
  )
})

it('checks cancellation before starting or repeating a plain helper', async () => {
  let calls = 0
  const stop = AbortSignal.abort('stop')
  const cancelled = await scoped(stop, () => right(++calls))
  expect(cancelled).toEqual(left(aborted('stop')))
  expect(calls).toBe(0)
  const run = await schedule(async ({ signal, now }) => {
    const result = await retry(
      async (child) => {
        if (child.aborted) return left({ _tag: 'Cancelled' })
        return ++calls === 1 ? left({ _tag: 'Busy', delay: 4 }) : right('ok')
      },
      { signal, attempts: 2, on: { Busy: ({ delay }) => delay } },
    )
    expectTypeOf(result).toEqualTypeOf<
      Exit<
        | { readonly _tag: 'Busy'; readonly delay: 4 }
        | { readonly _tag: 'Cancelled' },
        'ok'
      >
    >()
    return { result, elapsed: now() }
  })
  expect(run).toMatchObject({
    value: { outcome: { result: right('ok'), elapsed: 4 } },
  })
  expect(calls).toBe(2)
})

it('does not retry a release-only tag when a helper returns a cleanup report', async () => {
  const jam = left(cleanupFailed([{ _tag: 'Busy' }]))
  let calls = 0
  const result = await retry(
    () => {
      calls++
      return jam
    },
    // @ts-expect-error Busy can occur only during cleanup.
    { attempts: 2, on: ['Busy'] },
  )
  expect(result).toBe(jam)
  expect(calls).toBe(1)
})

it('accepts a promised fork and rejects accidental data', async () => {
  // @ts-expect-error A serialized refusal has no delegation protocol.
  const data = await scoped(() => ({ _tag: 'Left', error: 'busy' }))
  expect(data).toMatchObject({
    error: { _tag: 'Rejected', cause: expect.any(TypeError) },
  })
  const nested = await scoped(async (s) => s.fork(() => right(17)))
  expectTypeOf(nested).toEqualTypeOf<Exit<never, 17>>()
  expect(nested).toEqual(right(17))
})
it('infers unrelated return branches without taking the first as the entire result', async () => {
  const values = await scoped((s) => (s.aborted ? right('no') : right(1)))
  expectTypeOf(values).toEqualTypeOf<Exit<never, 'no' | 1>>()
  expect(values).toEqual(right(1))

  const failures = await scoped(async (s) =>
    s.aborted ? left('a') : left('b'),
  )
  expectTypeOf(failures).toEqualTypeOf<Exit<'a' | 'b', never>>()
  expect(failures).toEqual(left('b'))
})

it('infers both branches when only a cache miss suspends', async () => {
  const miss = left({ _tag: 'Busy', delay: 0 })
  let attempts = 0
  const cached = await retry(
    () => (++attempts === 1 ? Promise.resolve(miss) : right('ticket')),
    {
      attempts: 2,
      on: {
        Busy: (error) => {
          expectTypeOf(error.delay).toEqualTypeOf<0>()
          return error.delay
        },
      },
    },
  )
  expectTypeOf(cached).toEqualTypeOf<Exit<typeof miss.error, 'ticket'>>()
  expect(cached).toEqual(right('ticket'))

  const later = await deadline({ ms: 1000 }, (s) =>
    s.aborted ? miss : Promise.resolve(right(17)),
  )
  expectTypeOf(later).toEqualTypeOf<Exit<typeof miss.error | Timeout, 17>>()
  expect(later).toEqual(right(17))
})

it('preserves recovered literals and the remaining retry tag across sibling forks', async () => {
  type Held = { _tag: 'Held'; amount: 2 }
  const lookup = (s: AbortSignal): Either<Busy | Held, 17> =>
    s.aborted
      ? left({ _tag: 'Busy', delay: 0 })
      : left({ _tag: 'Held', amount: 2 })
  const batch = await retry(
    (owner) =>
      scoped(owner, (child) =>
        child.forkAll({
          fare: (signal) =>
            recover(lookup(signal), { Held: (e) => right(e.amount) }),
          deck: async () => right('upper'),
          valid: async function* () {
            return yield* right(true)
          },
        }),
      ),
    {
      attempts: 2,
      on: { Busy: (error) => error.delay },
    },
  )
  expectTypeOf(batch).toEqualTypeOf<
    Exit<Busy, { fare: 2 | 17; deck: 'upper'; valid: true }>
  >()
  expect(batch).toEqual(right({ fare: 2, deck: 'upper', valid: true }))
})

it('hands a live job to a helper and joins only the final return of the scope', async () => {
  const answer = Promise.withResolvers<void>()
  let finished = false
  async function start(s: ScopeSignal) {
    return s.fork(async () => {
      await answer.promise
      finished = true
      return right(17)
    })
  }
  const exit = await scoped(async (s) => {
    const job = await start(s)
    expectTypeOf(job).toEqualTypeOf<Fork<Exit<never, 17>>>()
    expect(finished).toBe(false)
    expect(await Promise.resolve(job)).toBe(job)
    answer.resolve()
    return job
  })
  expectTypeOf(exit).toEqualTypeOf<Exit<never, 17>>()
  expect(exit).toEqual(right(17))
  expect(finished).toBe(true)
})

it('infers both async branches and retries only a primary fork refusal', async () => {
  const busy = left({ _tag: 'Busy', delay: 0 })
  const jam = left({ _tag: 'Jam' })
  let tries = 0
  const exit = await retry(
    async (s) => {
      if (s.aborted) return right('cached')
      return s.fork(async function* () {
        if (++tries === 1) return yield* busy
        yield* acquire(() => 'printer', { release: () => jam })
        return 17 as const
      })
    },
    { attempts: 3, on: { Busy: (e) => e.delay } },
  )
  expectTypeOf(exit).toEqualTypeOf<
    Exit<typeof busy.error, 'cached' | 17, typeof jam.error>
  >()
  expect(exit).toEqual(left(cleanupFailed([jam.error])))
  expect(tries).toBe(2)

  const timed = await deadline({ ms: 1000 }, async (s) =>
    s.fork(() => right(Promise.resolve(42 as const))),
  )
  expectTypeOf(timed).toEqualTypeOf<Exit<Timeout, 42>>()
  expect(timed).toEqual(right(42))
})
