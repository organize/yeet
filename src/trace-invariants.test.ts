import * as fc from 'fast-check'
import { expect, it } from 'vitest'

import {
  createTrace,
  explain,
  named,
  type Trace,
  type TraceEvent,
} from './diagnostics.ts'
import { left, right, scoped, retry, type ScopeSignal } from './index.ts'
import { checkProperty } from './property.test-helper.ts'
import { assertTraceLifetimes } from './trace-invariants.test-helper.ts'

it('settles an immediate race once even when both tasks finish before notification', async () => {
  const trace = createTrace()
  const outcome = await scoped(trace.signal, async function* (owner) {
    return yield* await owner.forkRace([() => right(1), () => right(2)])
  })
  expect(outcome).toEqual(right(1))
  const snapshot = trace.snapshot()
  assertTraceLifetimes(snapshot)
  expect(explain(snapshot).roots[0]?.cancellations).toEqual([])
})

const job = fc.record({
  busy: fc.boolean(),
  fail: fc.boolean(),
  broken: fc.boolean(),
  delay: fc.integer({ min: 0, max: 3 }),
})
type Job = typeof job extends fc.Arbitrary<infer T> ? T : never
type Mode = 'forkAll' | 'forkFirst' | 'forkRace'

async function run(mode: Mode, plans: Job[], trace?: Trace) {
  const effects: string[] = []
  const tasks = plans.map(({ busy, fail, broken, delay }, id) =>
    named(`task ${id}`, async (signal: ScopeSignal) => {
      let n = 0
      return retry(
        { signal, attempts: 2, on: ['Busy'] },
        async function* (attempt) {
          const token = `${id}.${++n}`
          yield* attempt.acquire(
            () => {
              effects.push(`open ${token}`)
              return right(token)
            },
            async (resource) => {
              effects.push(`close ${resource}`)
              if (broken) return Promise.reject(resource)
            },
          )
          for (let i = 0; i < delay; i++) await Promise.resolve()
          if (busy && n === 1) return left({ _tag: 'Busy', id })
          return fail ? left({ _tag: 'Denied', id }) : right(id)
        },
      )
    }),
  )
  async function* body(owner: ScopeSignal) {
    if (mode === 'forkAll') return yield* await owner.forkAll(tasks)
    return yield* await owner[mode](tasks)
  }
  const outcome = await (trace ? scoped(trace.signal, body) : scoped(body))
  return { outcome, effects }
}

function withoutTime(event: TraceEvent) {
  return { ...event, at: 0 }
}

it('preserves effects, settlement and the retained suffix through races and cleanup', async () => {
  await checkProperty(
    'trace-ownership',
    fc.property(
      fc.constantFrom<Mode>('forkAll', 'forkFirst', 'forkRace'),
      fc.array(job, { minLength: 1, maxLength: 4 }),
      fc.integer({ min: 0, max: 48 }),
      async (mode, plans, capacity) => {
        const full = createTrace()
        const feed: TraceEvent[] = []
        const limited = createTrace({
          capacity,
          onEvent(event) {
            feed.push(event)
          },
        })
        const plain = await run(mode, plans)
        expect(await run(mode, plans, full)).toEqual(plain)
        expect(await run(mode, plans, limited)).toEqual(plain)
        const all = full.snapshot()
        const tail = limited.snapshot()
        assertTraceLifetimes(all)
        expect(tail.pending).toEqual([])
        expect(feed.map(withoutTime)).toEqual(all.events.map(withoutTime))
        expect(tail.dropped).toBe(Math.max(0, all.events.length - capacity))
        expect(tail.events).toEqual(feed.slice(tail.dropped))
        expect(
          all.events.filter((e) => e.kind === 'release' && e.phase === 'start')
            .length,
        ).toBe(plain.effects.filter((e) => e.startsWith('close')).length)
      },
    ),
  )
}, 30000)

it('allows a failing observer to start another job and inspect the same recorder', async () => {
  const seen: number[] = []
  const pending: number[][] = []
  const nested: Promise<unknown>[] = []
  const trace = createTrace({
    onEvent(event): void | Promise<never> {
      seen.push(event.id)
      pending.push(trace.pending().map((entry) => entry.operation))
      if (event.id === 1) {
        nested.push(
          scoped(trace.signal, async function* () {
            return yield* right('inner')
          }),
        )
      }
      if (event.id % 2 === 0) return Promise.reject('sink unavailable')
      throw new Error('sink unavailable')
    },
  })
  const result = await scoped(trace.signal, async function* (owner) {
    return yield* await owner.fork(() => right('outer'))
  })
  expect(result).toEqual(right('outer'))
  expect(await Promise.all(nested)).toEqual([right('inner')])
  const snapshot = trace.snapshot()
  assertTraceLifetimes(snapshot)
  expect(snapshot.events.map((event) => event.id)).toEqual(seen)
  expect(pending.slice(0, 2)).toEqual([[1], [1, 2]])
  expect(pending.at(-1)).toEqual([])
  expect(explain(snapshot).roots.map((root) => root.outcome)).toEqual([
    'success',
    'success',
  ])
})

it('assigns unique event IDs even if a suppressed error descriptor reenters tracing', async () => {
  const trace = createTrace()
  const nested: Promise<unknown>[] = []
  const error = new Proxy(
    { _tag: 'Suppressed', error: { _tag: 'Busy' }, suppressed: [] },
    {
      getOwnPropertyDescriptor(target, key) {
        if (key === 'error' && !nested.length) {
          nested.push(
            scoped(trace.signal, async function* () {
              return yield* right(1)
            }),
          )
        }
        return Reflect.getOwnPropertyDescriptor(target, key)
      },
    },
  )
  const failure = left(error)
  const outcome = await scoped(trace.signal, async function* () {
    return yield* failure
  })
  expect(outcome).toBe(failure)
  expect(await Promise.all(nested)).toEqual([right(1)])
  assertTraceLifetimes(trace.snapshot())
})
