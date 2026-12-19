import { it, expect, expectTypeOf } from 'vitest'

import { createTrace, named, explain, formatTrace } from './diagnostics.ts'
import {
  scoped,
  right,
  left,
  retry,
  type ScopeSignal,
  type Exit,
} from './index.ts'

it('preserves task inference and inline contextual types', async () => {
  const trace = createTrace()
  const result = await scoped(
    trace.signal,
    named('checkout', async function* (owner) {
      expectTypeOf(owner).toEqualTypeOf<ScopeSignal>()
      const outcome = await owner.fork(
        named('payment', (child) => {
          expectTypeOf(child).toEqualTypeOf<ScopeSignal>()
          return child.aborted
            ? left({ _tag: 'Cancelled' })
            : right(42 as const)
        }),
      )
      expectTypeOf(outcome).toEqualTypeOf<
        Exit<{ readonly _tag: 'Cancelled' }, 42>
      >()
      for await (const { result } of owner.forkEach(
        [1],
        { concurrency: 1 },
        named('validate', (item, signal, index) => {
          expectTypeOf(item).toEqualTypeOf<number>()
          expectTypeOf(signal).toEqualTypeOf<ScopeSignal>()
          expectTypeOf(index).toEqualTypeOf<number>()
          return right(item)
        }),
      ))
        yield* result
      return yield* outcome
    }),
  )
  expect(result).toEqual(right(42))
  expect(
    trace
      .snapshot()
      .events.filter((e) => e.phase === 'start')
      .map((e) => e.label),
  ).toEqual(['checkout', 'payment', 'validate'])
})

it('accepts a standalone named task', () => {
  const task = named('test', (signal) => right(signal.aborted))
  expectTypeOf(task).toEqualTypeOf<
    (signal: ScopeSignal) => ReturnType<typeof right<boolean>>
  >()
})

it('keeps generic tasks, overloads and explicit signatures intact', () => {
  function echo(value: 1): 1
  function echo(value: 2): 2
  function echo(value: number) {
    return value
  }
  const overload = named('echo', echo)
  expectTypeOf(overload).toEqualTypeOf<typeof echo>()
  const generic = <T>(value: T) => right(value)
  expectTypeOf(named('generic', generic)).toEqualTypeOf<typeof generic>()
  const item = (n: number) => right(n)
  expectTypeOf(named('item', item)).toEqualTypeOf<typeof item>()
})

it('forwards the same receiver and promise without modifying a frozen task', () => {
  const ready = Promise.resolve(right(1))
  // The promise identity is the assertion under test.
  // oxlint-disable-next-line typescript/promise-function-async
  const original = Object.freeze(function (this: { ready: typeof ready }) {
    return this.ready
  })
  const callback = named('load', original)
  expect(callback.call({ ready })).toBe(ready)
  expect(Object.getOwnPropertySymbols(original)).toEqual([])
})

it('links the domain failure through cleanup, and reports cancellation separately', async () => {
  const trace = createTrace()
  const job = await scoped(
    trace.signal,
    named('checkout', async function* (owner) {
      yield* owner.acquire(
        named('ledger', () => right(1)),
        async () => Promise.reject('offline'),
      )
      return yield* await owner.forkAll([
        named('charge', () => left({ _tag: 'Declined' })),
        named('reserve', async (child) => {
          await new Promise<void>((resolve) =>
            child.addEventListener('abort', () => resolve()),
          )
          return right(1)
        }),
      ])
    }),
  )
  expect(job).toMatchObject({
    error: { _tag: 'Suppressed', error: { _tag: 'Declined' } },
  })
  const snapshot = trace.snapshot()
  const report = explain(snapshot)
  expect(explain(JSON.parse(JSON.stringify(snapshot)))).toEqual(report)
  expect(report.roots).toHaveLength(1)
  const root = report.roots[0]!
  expect(root.root).toMatchObject({
    label: 'checkout',
    tag: 'Suppressed',
    primaryTag: 'Declined',
  })
  expect(root.origin).toMatchObject({ label: 'charge', tag: 'Declined' })
  expect(root.failedReleases.map((e) => e.label)).toEqual(['ledger'])
  expect(root.cancellations.map((e) => e.label)).toEqual(['reserve'])
  expect(report.summary).toContain('"Declined" in "charge"')
  expect(formatTrace(snapshot)).toContain('"charge" forkAll[0]')
})

it('links a winner even when a sibling fails during cleanup', async () => {
  const trace = createTrace()
  const ready = Promise.withResolvers<void>()
  await scoped(trace.signal, async function* (scope) {
    return yield* await scope.forkAll([
      named('primary', async () => {
        await ready.promise
        return left({ _tag: 'Recount' })
      }),
      async function* (child) {
        yield* child.acquire(
          () => right(1),
          async () => Promise.reject('jam'),
        )
        ready.resolve()
        await new Promise<void>((resolve) =>
          child.addEventListener('abort', () => resolve()),
        )
        return 2
      },
    ])
  })
  const root = explain(trace.snapshot()).roots[0]!
  expect(root.origin).toMatchObject({ label: 'primary', tag: 'Recount' })
  expect(root.failedReleases).toHaveLength(1)
})

it('keeps failures local to their root and ignores recovered attempts and race losers', async () => {
  const trace = createTrace()
  let count = 0
  const gate = Promise.withResolvers<void>()
  const waiting = scoped(
    trace.signal,
    named('first', async function* (owner) {
      await gate.promise
      const handle = yield* owner.spawn(
        named('renew', () => left({ _tag: 'Expired' })),
      )
      return yield* await handle.join()
    }),
  )
  await retry(
    { signal: trace.signal, attempts: 2, on: ['Busy'] },
    named('retry', async function* () {
      if (!count++) return yield* left({ _tag: 'Busy' })
      return yield* right(1)
    }),
  )
  await scoped(trace.signal, async function* (owner) {
    return yield* await owner.forkRace([
      () => right(1),
      async (child) => {
        await new Promise<void>((resolve) =>
          child.addEventListener('abort', () => resolve()),
        )
        return left({ _tag: 'Late' })
      },
    ])
  })
  const live = explain(trace.snapshot())
  expect(live.roots.map((r) => r.outcome)).toEqual([
    'pending',
    'success',
    'success',
  ])
  gate.resolve()
  await waiting
  const { roots, summary } = explain(trace.snapshot())
  expect(roots[0]?.origin?.label).toBe('renew')
  expect(roots[1]?.chain).toEqual([])
  expect(roots[2]?.cancellations).toHaveLength(1)
  expect(summary).not.toContain('Busy')
  expect(summary).not.toContain('Late')
})

it('identifies a release-only failure and does not invent an evicted cause', async () => {
  for (const capacity of [1, 32]) {
    const trace = createTrace({ capacity })
    await scoped(trace.signal, async function* (owner) {
      return yield* owner.acquire(
        () => right(1),
        named('flush', async () => Promise.reject('offline')),
      )
    })
    const report = explain(trace.snapshot())
    const root = report.roots[0]!
    expect(root.outcome).toBe('failure')
    if (capacity === 1) {
      expect(root.origin).toBeUndefined()
      expect(report.summary).toContain('earlier cause unavailable')
    } else
      expect(root.origin).toMatchObject({ label: 'flush', kind: 'release' })
  }
})

it('does not read a task label when diagnostics are disabled', async () => {
  let reads = 0
  const task = new Proxy(() => right(1), {
    get() {
      reads++
      throw new Error('opaque')
    },
  })
  expect(
    await scoped(async function* (owner) {
      return yield* await owner.fork(task)
    }),
  ).toEqual(right(1))
  expect(reads).toBe(0)
  expect(
    await scoped(createTrace().signal, async function* (owner) {
      return yield* await owner.fork(task)
    }),
  ).toEqual(right(1))
})

it('separates normal scope closure from the release that ultimately failed', async () => {
  const trace = createTrace()
  await scoped(trace.signal, async function* (owner) {
    yield* owner.acquire(
      () => right(1),
      named('close-db', async () => Promise.reject('disk')),
    )
    void owner.fork(
      named('monitor', async (child) => {
        await new Promise<void>((resolve) =>
          child.addEventListener('abort', () => resolve()),
        )
        return right(1)
      }),
    )
    return 1
  })
  const root = explain(trace.snapshot()).roots[0]!
  expect(root.origin?.label).toBe('close-db')
  expect(root.cancellations.map((e) => e.tag)).toEqual([
    'ScopeClosed',
    'Aborted',
  ])
})

it('points at the last attempt when retries run out', async () => {
  const trace = createTrace()
  await retry(
    { signal: trace.signal, attempts: 3, on: ['Busy'] },
    named('fetch', async function* () {
      return yield* left({ _tag: 'Busy' })
    }),
  )
  expect(explain(trace.snapshot()).roots[0]?.origin).toMatchObject({
    kind: 'attempt',
    index: 3,
    label: 'fetch',
    tag: 'Busy',
  })
})
