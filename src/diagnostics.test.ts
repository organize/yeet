import { expect, it } from 'vitest'

import { createTrace, formatTrace, type TraceEvent } from './diagnostics.ts'
import {
  deadline,
  left,
  retry,
  right,
  scoped,
  type ScopeSignal,
} from './index.ts'

it('explains why a sibling was cancelled and what still holds the scope open', async () => {
  const events: TraceEvent[] = []
  const trace = createTrace({
    onEvent(event): void | Promise<never> {
      events.push(event)
      if (event.id % 2) throw new Error('offline')
      return Promise.reject('offline')
    },
  })
  const releasing = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const failure = left({ _tag: 'Declined', private: 123n })
  const pending = scoped(trace.signal, async function* (scope) {
    yield* scope.acquire(
      () => right(1),
      async () => {
        releasing.resolve()
        await gate.promise
      },
    )
    return yield* await scope.forkAll([
      () => failure,
      async (child) => {
        await new Promise<void>((resolve) =>
          child.addEventListener('abort', () => resolve()),
        )
        return right(2)
      },
    ])
  })
  await releasing.promise
  const live = trace.snapshot()
  expect(live.pending.map((e) => e.kind)).toEqual(['scoped', 'release'])
  expect(formatTrace(live)).toContain('release · running')
  gate.resolve()
  expect(await pending).toBe(failure)
  const done = trace.snapshot()
  expect(done.pending).toEqual([])
  expect(live.pending).toHaveLength(2)
  expect(done.events).toEqual(events)
  expect(events.every(Object.isFrozen)).toBe(true)
  expect(JSON.stringify(done)).not.toContain('private')
  const winner = events.find(
    (e) => e.kind === 'forkAll' && e.index === 0 && e.phase === 'failure',
  )!
  expect(winner.tag).toBe('Declined')
  expect(events.find((e) => e.phase === 'cancel')).toMatchObject({
    index: 1,
    cause: winner.id,
  })
  expect(events.at(-1)?.cause).toBe(winner.id)
  for (const event of events) {
    expect(events[event.operation - 1]?.phase).toBe('start')
    expect(event.cause ?? 0).toBeLessThan(event.id)
  }
})

it('links retries, backoff and nested deadlines without crossing recordings', async () => {
  const trace = createTrace()
  const other = createTrace()
  let n = 0
  const result = await deadline(
    { signal: trace.signal, ms: 5000 },
    async function* (owner) {
      return yield* await retry(
        { signal: owner, attempts: 2, on: ['Busy'], backoffMs: 1 },
        async function* () {
          if (++n === 1) return yield* left({ _tag: 'Busy' })
          return yield* right(n)
        },
      )
    },
  )
  expect(result).toEqual(right(2))
  const { events, pending } = trace.snapshot()
  expect(pending).toEqual([])
  const starts = events.filter((e) => e.phase === 'start')
  expect(starts.map((e) => e.kind)).toEqual([
    'deadline',
    'retry',
    'attempt',
    'backoff',
    'attempt',
  ])
  expect(starts[2]).toMatchObject({ parent: starts[1]?.id, index: 1 })
  expect(events[starts[3]!.cause! - 1]?.tag).toBe('Busy')
  expect(starts[4]?.index).toBe(2)
  expect(other.snapshot().events).toEqual([])
})

it('propagates parent cancellation through a worker and observes an expired deadline', async () => {
  const parent = new AbortController()
  const trace = createTrace(parent)
  await scoped(trace.signal, async function* (scope) {
    for await (const { result } of scope.forkEach(
      [0],
      { concurrency: 1 },
      () => {
        parent.abort('stop')
        return right(1)
      },
    ))
      yield* result
  })
  const { events, pending } = trace.snapshot()
  const cancellations = events.filter((e) => e.phase === 'cancel')
  expect(cancellations[1]).toMatchObject({
    kind: 'forkEach',
    index: 0,
    cause: cancellations[0]?.id,
  })
  expect(pending).toEqual([])
  const expired = createTrace()
  await deadline({ signal: expired.signal, ms: 0 }, async function* () {
    return yield* right(1)
  })
  expect(expired.snapshot().events.at(-1)).toMatchObject({
    phase: 'failure',
    tag: 'Timeout',
  })
})

it('records a failed acquisition as the cause of spawn failure', async () => {
  const trace = createTrace()
  const failure = left({ _tag: 'Locked' })
  const result = await scoped(trace.signal, async function* (scope) {
    const task = yield* scope.spawn(async function* (child) {
      return yield* child.acquire(
        () => failure,
        () => {},
      )
    })
    return yield* await task.join()
  })
  expect(result).toEqual(failure)
  const { events, pending } = trace.snapshot()
  expect(pending).toEqual([])
  const sources = events
    .filter((e) => e.phase === 'cancel')
    .map((e) => events[e.cause! - 1]?.kind)
  expect(sources).toEqual(['acquire', 'spawn'])
})

it('preserves receiver, getter count, LIFO and suppressed disposal failures', async () => {
  const trace = createTrace()
  const log: string[] = []
  const file = {
    get [Symbol.dispose]() {
      log.push('read')
      return function (this: unknown) {
        expect(this).toBe(file)
        log.push('file')
        throw new Error('disk')
      }
    },
  }
  const outcome = await scoped(trace.signal, async function* (scope) {
    yield* scope.acquire(() => file)
    yield* scope.acquire(() => ({
      async [Symbol.asyncDispose]() {
        log.push('buffer')
      },
    }))
    return yield* left({ _tag: 'Failed' })
  })
  expect(log).toEqual(['read', 'buffer', 'file'])
  expect(outcome).toMatchObject({
    error: { _tag: 'Suppressed', error: { _tag: 'Failed' } },
  })
  const { events, pending } = trace.snapshot()
  expect(
    events.filter((e) => e.kind === 'release').map((e) => e.phase),
  ).toEqual(['start', 'success', 'start', 'failure'])
  expect(pending).toEqual([])
})

it('does not read error getters or turn observer errors into domain failures', async () => {
  let reads = 0
  const error = {
    get _tag() {
      reads++
      return 'Bad'
    },
  }
  const trace = createTrace()
  const result = await scoped(trace.signal, async function* () {
    return yield* left(error)
  })
  expect(reads).toBe(0)
  expect(result._tag).toBe('Left')
  expect(trace.snapshot().events.at(-1)?.tag).toBeUndefined()
})

it.each([1, 4])(
  'keeps %i releases on the same turns relative to a competing worker',
  async (count) => {
    for (let turns = 0; turns < 40; turns++) {
      async function* body(scope: ScopeSignal) {
        return yield* await scope.forkRace([
          async function* (child) {
            for (let index = 0; index < count; index++)
              yield* child.acquire(
                () => right(1),
                index % 2 ? () => {} : async () => {},
              )
            return 1
          },
          async () => {
            for (let i = 0; i < turns; i++) await Promise.resolve()
            return right(2)
          },
        ])
      }
      expect(await scoped(createTrace().signal, body)).toEqual(
        await scoped(body),
      )
    }
  },
)

it('keeps recording if observer setup fails and respects an unreadable parent', async () => {
  const trace = createTrace({
    get onEvent(): never {
      throw new Error('offline')
    },
  })
  expect(
    await scoped(trace.signal, async function* () {
      return yield* right(1)
    }),
  ).toEqual(right(1))
  expect(trace.snapshot().events.at(-1)?.phase).toBe('success')

  const broken = createTrace({
    get signal(): never {
      throw new Error('offline')
    },
  })
  expect(
    await scoped(broken.signal, async function* () {
      return yield* right(2)
    }),
  ).toMatchObject({ error: { _tag: 'Aborted' } })
  expect(broken.snapshot().pending).toEqual([])
})

it('does not attribute a cached failure to an arbitrary sibling', async () => {
  const trace = createTrace()
  const cached = left({ _tag: 'Unavailable' })
  await scoped(trace.signal, async function* (owner) {
    const first = await owner.fork(() => cached)
    await owner.fork(() => cached)
    return yield* first
  })
  const { events } = trace.snapshot()
  expect(events.at(-2)).toMatchObject({ kind: 'scoped', phase: 'closing' })
  expect(events.at(-2)?.cause).toBeUndefined()
})

it('compares live and settled snapshots without repeating the shared history', async () => {
  const trace = createTrace()
  const started = Promise.withResolvers<void>()
  const done = Promise.withResolvers<void>()
  const job = scoped(trace.signal, async function* () {
    started.resolve()
    await done.promise
    return yield* right(1)
  })
  await started.promise
  const live = trace.snapshot()
  done.resolve()
  await job
  const settled = trace.snapshot()
  const comparison = formatTrace(live, settled)
  expect(comparison).not.toContain('scoped start')
  expect(comparison).toContain('- Pending (1)')
  expect(comparison).toContain('scoped success')
  expect(comparison).toContain('+ Pending (0)')
  expect(formatTrace(live, live)).toBe('Identical timelines')
  expect([live, settled].map(formatTrace)).toEqual([
    formatTrace(live),
    formatTrace(settled),
  ])
})
