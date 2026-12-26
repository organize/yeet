import { expect, expectTypeOf, it } from 'vitest'

import {
  acquire,
  deadline,
  retry,
  scoped,
  left,
  right,
  type Left,
  type OutcomePromise,
  type Exit,
  type Timeout,
  type Right,
} from './index.ts'
import { schedule, checkSchedules, type Controls } from './testing.ts'
import { assertTraceLifetimes } from './trace-invariants.test-helper.ts'

it('explores both orders at a deadline and cancels outstanding sleeps', async () => {
  const seen: string[] = []
  const result = await checkSchedules(
    async ({ signal, sleep }) =>
      deadline({ signal, ms: 10 }, async function* (s) {
        await sleep(10, s)
        return yield* right('done')
      }),
    (outcome) => {
      seen.push(outcome._tag)
      return right(undefined)
    },
  )
  expect(result).toEqual(right({ runs: 2 }))
  expect(seen).toEqual(['Left', 'Right'])
})

it('allows time to pass before a gate and keeps concurrent clocks isolated', async () => {
  const runs = await Promise.all(
    [10, 1000000].map(async (ms) => {
      const seen: number[] = []
      const result = await checkSchedules(
        async ({ sleep, gate, now }) => {
          const read = gate('read').then(now)
          await sleep(ms)
          return read
        },
        (time) => {
          seen.push(time)
          return right(undefined)
        },
      )
      expect(result).toEqual(right({ runs: 2 }))
      return seen
    }),
  )
  expect(runs).toEqual([
    [0, 10],
    [0, 1000000],
  ])
})

it('interrupts nested retry backoff at the outer deadline and traces virtual time', async () => {
  let calls = 0
  const run = await schedule(
    async ({ signal }) =>
      deadline({ signal, ms: 12 }, async function* (s) {
        return yield* s.fork(async function* (child) {
          return yield* retry(
            { signal: child, attempts: 3, on: ['Busy'], backoffMs: 10 },
            async function* () {
              calls++
              return yield* left({ _tag: 'Busy' })
            },
          )
        })
      }),
    { trace: true },
  )
  if (run._tag === 'Left') throw new Error(JSON.stringify(run.error))
  expect(calls).toBe(2)
  expect(run.value.outcome).toEqual(left({ _tag: 'Timeout', ms: 12 }))
  expect(run.value.decisions.map((d) => d.selected)).toEqual([
    'backoff timer#1 at 10ms',
    'deadline timer#1 at 12ms',
  ])
  const snapshot = run.value.snapshot!
  assertTraceLifetimes(snapshot)
  expect(snapshot.at).toBe(12)
  expect(
    snapshot.events.filter((e) => e.kind === 'backoff').map((e) => e.at),
  ).toEqual([0, 10, 10, 12])
})

it('explores the product of concurrent choices in request order', async () => {
  const results: string[] = []
  const report = await checkSchedules(
    async ({ choose }) => {
      const a = choose(
        right(1),
        left({ _tag: 'Busy' }),
        left({ _tag: 'Missing' }),
      )
      expectTypeOf(a).toEqualTypeOf<
        OutcomePromise<
          | Right<number>
          | Left<{ readonly _tag: 'Busy' }, never>
          | Left<{ readonly _tag: 'Missing' }, never>
        >
      >()
      const [first, second] = await Promise.all([a, choose('ok', 'broken')])
      return [first._tag === 'Left' ? first.error._tag : 'ok', second].join('/')
    },
    (answer) => {
      results.push(answer)
      return right(undefined)
    },
  )
  expect(report).toEqual(right({ runs: 6 }))
  expect(results).toEqual([
    'ok/ok',
    'Busy/ok',
    'Missing/ok',
    'ok/broken',
    'Busy/broken',
    'Missing/broken',
  ])
})

async function incident(
  { gate, signal, choose, sleep, now }: Controls,
  delay: number,
) {
  return scoped(signal, async function* () {
    yield* acquire(
      () => 1,
      async () => {
        await sleep(2)
      },
    )
    const answer = await choose('ok', 'busy')
    const ack = gate('ack').then(now)
    await sleep(delay)
    return { answer, at: await ack }
  })
}

it('shrinks a fault, input and timer race together and replays the violation directly', async () => {
  const report = await checkSchedules(
    incident,
    (result) =>
      result._tag === 'Right' &&
      result.value.answer === 'busy' &&
      result.value.at > 0
        ? left({ _tag: 'Late', at: result.value.at })
        : right(undefined),
    {
      seed: 42,
      maxRuns: 100,
      generate: () => 10,
      smaller: (n) => (n > 1 ? [n - 1] : []),
      shrink: true,
    },
  )
  if (report._tag !== 'Left' || report.error._tag !== 'Violation')
    throw new Error(JSON.stringify(report))
  const violation = report.error
  expect(violation.input).toBe(1)
  expect(violation.error).toEqual({ _tag: 'Late', at: 1 })
  for (const saved of [violation, violation.original!]) {
    const rerun = await schedule(incident, { replay: saved, trace: true })
    if (rerun._tag === 'Left') throw new Error(JSON.stringify(rerun.error))
    expectTypeOf(rerun.value.outcome).toEqualTypeOf<typeof saved.outcome>()
    expect(rerun.value.outcome).toEqual(saved.outcome)
    expect(rerun.value.decisions).toEqual(saved.replay.decisions)
    expect(rerun.value.snapshot?.at).toBe(saved.input + 2)
    expect(rerun.value.timeline).toContain('choice#1[1]')
    expect(rerun.value.timeline).toContain(`at ${saved.input}ms`)
  }
  expect(
    await schedule(incident, {
      replay: { input: 2, replay: violation.replay },
    }),
  ).toMatchObject({ error: { _tag: 'Diverged', index: 1 } })
  const missingInput = async () =>
    // @ts-expect-error a path alone cannot supply the generated input
    schedule(incident, { replay: violation.replay })
  expectTypeOf(missingInput).toBeFunction()
})

it('bounds timed runs and drains suspended cleanup on a decision limit', async () => {
  const events: string[] = []
  const result = await schedule(
    async ({ sleep, signal }) =>
      scoped(signal, async function* () {
        yield* acquire(
          () => 1,
          async () => {
            await sleep(20)
            events.push('closed')
          },
        )
        await sleep(1)
        await sleep(2)
      }),
    { limit: 1 },
  )
  expect(result).toMatchObject({ error: { _tag: 'Limit', index: 1 } })
  expect(events).toEqual(['closed'])
  for (const ms of [-1, 0.5, Infinity]) {
    expect(await schedule(async ({ sleep }) => sleep(ms))).toMatchObject({
      error: { _tag: 'Rejected', cause: expect.any(RangeError) },
    })
  }
})

it('restores a serialized input and path beyond the usual decision budget', async () => {
  async function steps({ sleep, now }: Controls, count: number) {
    for (let i = 0; i < count; i++) await sleep(1)
    return now()
  }
  const report = await checkSchedules(steps, () => left('too late'), {
    generate: () => 257,
    seed: 1,
    maxRuns: 1,
    limit: 257,
  })
  if (report._tag !== 'Left' || report.error._tag !== 'Violation')
    throw new Error(JSON.stringify(report))
  const { input, replay } = report.error
  const saved = JSON.parse(JSON.stringify({ input, replay })) as {
    input: number
    replay: typeof replay
  }
  expect(await schedule(steps, { replay: saved })).toMatchObject({
    value: { outcome: 257 },
  })
  expect(await schedule(steps, { replay: saved, limit: 2 })).toMatchObject({
    error: { _tag: 'Limit', index: 2 },
  })
})

it('delegates and inspects the same choice without scheduling another answer', async () => {
  const busy = left({ _tag: 'Busy' })
  const ok = right(Promise.resolve(42))
  const seen: string[] = []
  const report = await checkSchedules(
    async ({ signal, choose }) => {
      const answer = choose(ok, busy)
      const inspect = await answer
      expect(Promise.resolve(answer)).toBe(answer)
      const result = await scoped(signal, async function* () {
        const first = yield* answer
        expectTypeOf(first).toEqualTypeOf<number>()
        return first + (yield* answer)
      })
      expectTypeOf(result).toEqualTypeOf<Exit<typeof busy.error, number>>()
      if (inspect._tag === 'Left') expect(result).toBe(busy)
      else expect(result).toEqual(right(84))
      return result
    },
    (result, path) => {
      expect(path.decisions).toHaveLength(1)
      seen.push(result._tag)
      return right(undefined)
    },
  )
  expect(report).toEqual(right({ runs: 2 }))
  expect(seen).toEqual(['Right', 'Left'])
})

it('preserves ordinary, mixed and promised choices as plain native promises', async () => {
  const run = await schedule(async ({ choose }) => {
    const plain = choose('ready', 'busy', 0)
    const mixed = choose(left('no'), 'yes')
    const borrowed = Object.freeze(Promise.resolve(right(3)))
    const pending = choose(borrowed, left('late'))
    const data = choose({ _tag: 'Right', value: 1 })
    expectTypeOf(plain).toEqualTypeOf<Promise<'ready' | 'busy' | 0>>()
    expectTypeOf(mixed).toEqualTypeOf<Promise<Left<'no', never> | 'yes'>>()
    expectTypeOf(pending).toEqualTypeOf<
      Promise<Right<number> | Left<'late', never>>
    >()
    expectTypeOf(data).toEqualTypeOf<
      Promise<{ readonly _tag: 'Right'; readonly value: 1 }>
    >()
    for (const promise of [plain, mixed, pending, data, borrowed])
      expect(Symbol.asyncIterator in promise).toBe(false)
    return Promise.all([plain, mixed, pending, data])
  })
  expect(run).toMatchObject({
    value: {
      outcome: ['ready', left('no'), right(3), { _tag: 'Right', value: 1 }],
    },
  })
})

it('replays Temporal deadlines, backoffs and sleeps as the same millisecond timers', async () => {
  function scenario(temporal: boolean) {
    const budget = temporal ? Temporal.Duration.from('PT1.5S') : 1500
    const delay = temporal
      ? Temporal.Duration.from({ microseconds: 250_000 })
      : 250
    return async ({ signal, sleep }: Controls) =>
      deadline({ signal, ms: budget }, async function* (owner) {
        return yield* retry(
          { signal: owner, attempts: 3, on: ['Busy'], backoffMs: delay },
          async function* (child) {
            await sleep(
              temporal ? Temporal.Duration.from({ seconds: 1 }) : 1000,
              child,
            )
            return yield* left({ _tag: 'Busy' })
          },
        )
      })
  }
  const timed = await schedule(scenario(true))
  if (timed._tag === 'Left') throw new Error(JSON.stringify(timed.error))
  expect(timed.value.outcome).toEqual(left({ _tag: 'Timeout', ms: 1500 }))
  expect(timed.value.decisions.map((d) => d.selected)).toEqual([
    'sleep timer#1 at 1000ms',
    'backoff timer#1 at 1250ms',
    'deadline timer#1 at 1500ms',
  ])
  const numeric = await schedule(scenario(false), { replay: timed.value })
  expect(numeric).toEqual(timed)
})

it('rejects invalid durations before work starts and never rounds a fractional timer', async () => {
  let calls = 0
  async function* body() {
    calls++
    return yield* right(1)
  }
  for (const iso of ['-PT1S', 'PT0.000001S', 'P1M', 'P1W', 'P25D']) {
    const duration = Temporal.Duration.from(iso)
    const expected = {
      _tag: 'Left',
      error: { _tag: 'Rejected', cause: expect.any(RangeError) },
    }
    expect(await deadline({ ms: duration }, body)).toMatchObject(expected)
    expect(
      await retry({ attempts: 1, on: [], backoffMs: duration }, body),
    ).toMatchObject(expected)
    if (iso !== 'P25D')
      expect(await schedule(({ sleep }) => sleep(duration))).toMatchObject(
        expected,
      )
  }
  const zero = await deadline({ ms: Temporal.Duration.from('PT0S') }, body)
  expectTypeOf(zero).toEqualTypeOf<Exit<Timeout, number>>()
  expect(zero).toEqual(left({ _tag: 'Timeout', ms: 0 }))
  expect(calls).toBe(0)
})

it('prunes only choice answers, leaving gate and timer orders independent', async () => {
  for (const [maxFaults, cases] of [
    [0, 1],
    [1, 9],
    [2, 37],
  ] as const) {
    const seen = new Set<string>()
    const result = await checkSchedules(
      async ({ choose, gate, sleep, now }) => {
        const bits = []
        for (let i = 0; i < 8; i++) bits.push(await choose(0, 1))
        const [at] = await Promise.all([gate('read').then(now), sleep(1)])
        return `${bits.join('')}/${at}`
      },
      (value) => {
        seen.add(value)
        return right(undefined)
      },
      { maxFaults },
    )
    expect(result).toEqual(right({ runs: 2 * cases }))
    expect(seen.size).toBe(2 * cases)
  }
})

it('shrinks and replays two independent faults with the original budget', async () => {
  async function night({ choose }: Controls) {
    const sky = await choose('clear', 'cloudy')
    const glue = await choose('dry', 'wet')
    const stamp = await choose('ok', 'lost')
    return { sky, glue, stamp }
  }
  const check = ({ sky, glue }: Awaited<ReturnType<typeof night>>) =>
    sky === 'cloudy' && glue === 'wet' ? left('late') : right(undefined)
  expect(await checkSchedules(night, check, { maxFaults: 1 })).toEqual(
    right({ runs: 4 }),
  )
  expect(await checkSchedules(night, check, { maxRuns: 4 })).toEqual(
    left({ _tag: 'Limit', runs: 4 }),
  )
  for (const options of [{}, { seed: 12 }, { maxFaults: 2, seed: 12 }]) {
    const report = await checkSchedules(night, check, {
      ...options,
      shrink: true,
    })
    if (report._tag !== 'Left' || report.error._tag !== 'Violation')
      throw new Error(JSON.stringify(report))
    const { outcome, replay } = report.error
    if (options.seed && options.maxFaults === undefined)
      expect(report.error.original?.outcome.stamp).toBe('lost')
    expect(outcome).toEqual({ sky: 'cloudy', glue: 'wet', stamp: 'ok' })
    const rerun = await schedule(night, {
      replay: JSON.parse(JSON.stringify(replay)),
    })
    expect(rerun).toMatchObject({
      value: { outcome, decisions: replay.decisions },
    })
  }
})

it('rejects invalid choice budgets before the scenario runs', async () => {
  for (const maxFaults of [-1, 0.5, Infinity, Number.NaN]) {
    const result = await checkSchedules(
      async () => {
        throw new Error('started')
      },
      () => right(undefined),
      { maxFaults },
    )
    expect(result).toMatchObject({
      error: { _tag: 'Rejected', cause: expect.any(RangeError) },
    })
  }
})

it('distinguishes a moving sleep timer from a gate with the same label', async () => {
  const report = await checkSchedules(
    async ({ gate, sleep, now }, ms) => {
      const read = gate('sleep timer').then(now)
      await sleep(ms)
      return read
    },
    (at) => (at > 0 ? left('late') : right(undefined)),
    {
      seed: 5,
      maxRuns: 1,
      generate: () => 10,
      smaller: (ms) => (ms > 1 ? [1] : []),
      shrink: true,
      maxContrasts: 1,
    },
  )
  expect(report).toMatchObject({
    error: {
      _tag: 'Violation',
      input: 1,
      outcome: 1,
      original: { input: 10, outcome: 10 },
      contrast: { passing: { input: 1, outcome: 0, index: 0 } },
    },
  })
})
