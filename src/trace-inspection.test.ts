import * as fc from 'fast-check'
import { setImmediate } from 'node:timers/promises'
import { expect, expectTypeOf, it } from 'vitest'

import {
  createTrace,
  formatTrace,
  type PendingOperation,
  type TraceEvent,
} from './diagnostics.ts'
import { left, right, scoped } from './index.ts'
import { checkProperty } from './property.test-helper.ts'

it('retains the chronological suffix across repeated wraps and streams every transition', async () => {
  await checkProperty(
    'trace-ring',
    fc.asyncProperty(
      fc.integer({ min: 0, max: 20 }),
      fc.array(fc.boolean(), { minLength: 1, maxLength: 12 }),
      async (capacity, failures) => {
        const feed: TraceEvent[] = []
        const trace = createTrace({
          capacity,
          onEvent(event) {
            feed.push(event)
          },
        })
        const result = await scoped(trace.signal, async function* (owner) {
          for (const fail of failures) {
            await owner.fork(() => (fail ? left('busy') : right(1)))
            const snapshot = trace.snapshot()
            expect(snapshot.events).toEqual(
              feed.slice(Math.max(0, feed.length - capacity)),
            )
            expect(snapshot.dropped + snapshot.events.length).toBe(feed.length)
            expect(snapshot.pending.map((entry) => entry.operation)).toEqual([
              1,
            ])
          }
          return yield* right(1)
        })
        expect(result).toEqual(right(1))
        expect(trace.pending()).toEqual([])
        expect(feed.map((event) => event.id)).toEqual(feed.map((_, i) => i + 1))
        const snapshot = trace.snapshot()
        expect(snapshot.events).toEqual(feed.slice(snapshot.dropped))
        expect(snapshot.events.length).toBe(Math.min(capacity, feed.length))
      },
    ),
  )
}, 20000)

it('keeps elapsed time and causal IDs after eviction, even in a synchronous sink', async () => {
  for (const capacity of [0, 1]) {
    const feed: TraceEvent[] = []
    const observed: number[][] = []
    const trace = createTrace({
      capacity,
      onEvent(event) {
        feed.push(event)
        observed.push(trace.pending().map((entry) => entry.operation))
      },
    })
    await scoped(trace.signal, async function* (scope) {
      return yield* await scope.fork(() => left({ _tag: 'Missing' }))
    })
    expect(observed[0]).toEqual([1])
    expect(observed[1]).toEqual([1, 2])
    expect(observed.at(-1)).toEqual([])
    expect(feed.at(-1)?.cause).toBe(
      feed.find((e) => e.kind === 'fork' && e.phase === 'failure')?.id,
    )
    const snapshot = trace.snapshot()
    expect(snapshot.dropped).toBe(feed.length - capacity)
    expect(formatTrace(snapshot)).toContain('earlier events omitted')
  }
})

it('falls back to streaming when a limit is invalid or unreadable', async () => {
  for (const options of [
    { capacity: -1 },
    { capacity: 1.5 },
    { capacity: Infinity },
    {
      get capacity(): never {
        throw new Error('offline')
      },
    },
  ]) {
    const trace = createTrace(options)
    expect(
      await scoped(trace.signal, async function* () {
        return yield* right(1)
      }),
    ).toEqual(right(1))
    expect(trace.snapshot()).toMatchObject({
      events: [],
      pending: [],
      dropped: 3,
    })
  }
})

it('samples a full broadcast queue without emitting per item or retaining payloads', async () => {
  const feed: TraceEvent[] = []
  const trace = createTrace({
    capacity: 1,
    onEvent(event) {
      feed.push(event)
    },
  })
  const gate = Promise.withResolvers<void>()
  const opened = Promise.withResolvers<void>()
  let reads = 0
  const job = scoped(trace.signal, async function* (owner) {
    return yield* await owner.broadcast(
      async function* () {
        for (let i = 0; i < 100; i++) {
          reads++
          yield 123n
        }
      },
      {
        async archive(items) {
          opened.resolve()
          await gate.promise
          let n = 0
          for await (const item of items) n += Number(item)
          return n
        },
        async [Symbol.for('audit')](items) {
          for await (const item of items) return item
          return 0n
        },
      },
      { maxLag: 2 },
    )
  })
  await opened.promise
  await setImmediate()
  const live = trace.snapshot()
  const stalledAt = reads
  gate.resolve()
  const outcome = await job
  expect(outcome).toEqual(
    right({ archive: 12300, [Symbol.for('audit')]: 123n }),
  )
  expect(stalledAt).toBe(2)
  expect(reads).toBe(100)
  const consumer = live.pending.find(
    (entry) => entry.kind === 'broadcast.consumer',
  )
  expect(consumer).toMatchObject({
    name: 'archive',
    lag: 2,
    maxLag: 2,
    state: 'consuming',
  })
  expect(
    live.pending.find((entry) => entry.kind === 'broadcast.producer'),
  ).toMatchObject({ state: 'blocked', maxLag: 2 })
  expect(feed.some((event) => event.name === 'Symbol(audit)')).toBe(true)
  expect(feed.some((event) => event.kind === 'forkAll')).toBe(false)
  expect(feed.length).toBeLessThan(30)
  expect(formatTrace(live)).toContain('blocked · maxLag 2')
  expect(formatTrace(live)).toContain('lag 2/2')
  expect(trace.pending()).toEqual([])
})

it('distinguishes selected, ready and waiting sources and joins early return', async () => {
  const trace = createTrace({ capacity: 0 })
  let saved: readonly PendingOperation[] = []
  const outcome = await scoped(trace.signal, async function* (owner) {
    const inputs = owner.select({
      async *a() {
        yield undefined
      },
      async *b() {
        yield 2n
      },
      async *slow(signal) {
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        )
        yield 'late'
      },
    })
    expect(trace.pending().length).toBe(1)
    for await (const _ of inputs) {
      await setImmediate()
      saved = trace.pending()
      break
    }
    return yield* right(1)
  })
  expect(outcome).toEqual(right(1))
  const sources = saved.filter((e) => e.kind === 'select.source')
  expect(sources.map((e) => [e.name, e.state])).toEqual([
    ['a', 'consuming'],
    ['b', 'ready'],
    ['slow', 'waiting'],
  ])
  expect(
    sources.every((e) => e.elapsedMs >= 0 && e.parent === saved[1]?.operation),
  ).toBe(true)
  expect(trace.pending()).toEqual([])
  expect(trace.snapshot().events).toEqual([])
})

it('closes failed selections when a source fails to open, pull or return', async () => {
  for (const stage of ['open', 'pull', 'return']) {
    const trace = createTrace()
    const result = await scoped(trace.signal, async function* (scope) {
      const selection = scope.select({
        records() {
          if (stage === 'open') throw new Error(stage)
          return (async function* () {
            if (stage === 'pull') throw new Error(stage)
            try {
              yield 1
            } finally {
              await Promise.reject(new Error(stage))
            }
          })()
        },
      })
      for await (const _ of selection) break
      return yield* right(1)
    })
    expect(result._tag).toBe('Left')
    expect(trace.pending()).toEqual([])
    expect(
      trace
        .snapshot()
        .events.filter(
          (e) => e.kind === 'select.source' && e.phase === 'failure',
        ),
    ).toHaveLength(1)
  }
})

it('narrows metadata and live state by kind', () => {
  expectTypeOf<
    Extract<TraceEvent, { kind: 'attempt' }>['index']
  >().toEqualTypeOf<number>()
  expectTypeOf<
    Extract<TraceEvent, { kind: 'broadcast.consumer' }>['name']
  >().toEqualTypeOf<string>()
  expectTypeOf<
    Extract<PendingOperation, { kind: 'broadcast.consumer' }>['lag']
  >().toEqualTypeOf<number>()
  expectTypeOf<
    Extract<PendingOperation, { kind: 'select.source' }>['state']
  >().toEqualTypeOf<
    'waiting' | 'ready' | 'consuming' | 'closing' | 'cancelled'
  >()
})
