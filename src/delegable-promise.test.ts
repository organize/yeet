import { expect, expectTypeOf, it } from 'vitest'

import {
  spawn,
  all,
  capture,
  deadline,
  either,
  left,
  retry,
  right,
  scoped,
  type Either,
  type DelegablePromise,
  type Rejected,
  type ScopeSignal,
} from './index.ts'
import { parse } from './schema.ts'
import { bytes, collectText, consume, json, text } from './stream.ts'
import { checkSchedules, schedule } from './testing.ts'

it('keeps native promise behavior and never alters a supplied promise', async () => {
  const foreign = Object.freeze(Promise.resolve(42))
  const job = capture(foreign)
  expectTypeOf(job).toEqualTypeOf<DelegablePromise<Either<Rejected, number>>>()
  expect(Object.getPrototypeOf(foreign)).toBe(Promise.prototype)
  expect(Symbol.asyncIterator in foreign).toBe(false)
  expect(Symbol.asyncIterator in Promise.prototype).toBe(false)
  expect(job).toBeInstanceOf(Promise)
  expect(job.constructor).toBe(Promise)
  expect(Promise.resolve(job)).toBe(job)
  expect(Object.hasOwn(job, Symbol.asyncIterator)).toBe(false)
  expect(Object.getPrototypeOf(job)).toBe(Object.getPrototypeOf(all([job])))
  const chained = job.then((value) => value)
  expect(Symbol.asyncIterator in chained).toBe(false)
  expect(await chained).toBe(await job)
  expect(await capture(job)).toBe(await job)
  const outcome = await either(async function* () {
    const n = yield* job
    const values = yield* all({ n: job, again: job })
    return n + values.n + values.again
  })
  expect(outcome).toEqual(right(126))
})

it('delegates scoped groups, child handles and bounded retries with one join', async () => {
  let calls = 0
  const base = () => right(3)
  const task = async function* (s: ScopeSignal) {
    const handle = yield* spawn(() => {
      calls++
      return right(4)
    })
    const job = handle.join()
    expect(handle.join()).toBe(job)
    const n = yield* job
    const child = yield* s.fork(base)
    const { value } = yield* s.forkAll({ value: base })
    const [item] = yield* s.forkAll([base])
    const first = yield* s.forkFirst([base])
    const winner = yield* s.forkRace([base])
    return n + child + value + item + first + winner
  }
  const outcome = await either(async function* () {
    const a = yield* scoped(task)
    const b = yield* deadline({ ms: 5000 }, task)
    const c = yield* retry({ attempts: 1, on: [] }, task)
    return [a, b, c]
  })
  expect(outcome).toEqual(right([19, 19, 19]))
  expect(calls).toBe(3)
})

it('shares a failure by identity and runs finally on each delegation', async () => {
  const miss = left({ _tag: 'Missing', id: 1 })
  const inner = either(async function* () {
    return yield* miss
  })
  let closed = 0
  const run = async function* () {
    try {
      yield* inner
      throw new Error('continued after failure')
    } finally {
      closed++
    }
  }
  const outer = either(run)
  expectTypeOf(outer).toEqualTypeOf<
    DelegablePromise<Either<Rejected | typeof miss.error, never>>
  >()
  for (const result of await Promise.all([inner, outer, either(run)]))
    expect(result).toBe(miss)
  expect(closed).toBe(2)
  expect(
    await either(async function* () {
      return yield* deadline({ ms: 0 }, async function* () {
        return yield* right(1)
      })
    }),
  ).toEqual(left({ _tag: 'Timeout', ms: 0 }))
})

it('delegates streams, broadcast, schema validation and schedule checks', async () => {
  const data = new TextEncoder().encode('42')
  const observed: string[] = []
  const outcome = await scoped(async function* (owner) {
    const raw = yield* bytes(data)
    const message = yield* text(raw)
    const decoded = yield* json(raw)
    const n = yield* parse(
      {
        '~standard': {
          version: 1,
          vendor: 'test',
          validate: () => ({ value: Number(decoded) }),
        },
      },
      decoded,
    )
    const { copy } = yield* owner.broadcast(
      async function* () {
        yield message
      },
      {
        copy: async (items) => collectText(items),
        log: async (items) =>
          consume(items, {
            each: (item) => {
              observed.push(item)
            },
          }),
      },
      { maxLag: 1 },
    )
    const scenario = async () => n
    const { outcome } = yield* schedule(scenario)
    const { runs } = yield* checkSchedules(scenario, () => right(undefined))
    return { copy, outcome, runs }
  })
  expect(outcome).toEqual(right({ copy: '42', outcome: 42, runs: 1 }))
  expect(observed).toEqual(['42'])
})
