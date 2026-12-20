import { isDeepStrictEqual } from 'node:util'
import { expect, expectTypeOf, it } from 'vitest'

import { createTrace } from './diagnostics.ts'
import {
  aborted,
  type Exit,
  type ScopeSignal,
  left,
  rejected,
  resource,
  retry,
  siblingSettled,
  right,
  scoped,
  suppressed,
} from './index.ts'
import { consume, lines, type StreamError } from './stream.ts'
import { checkSchedules } from './testing.ts'
import { assertTraceLifetimes } from './trace-invariants.test-helper.ts'

const busy = { _tag: 'Busy' } as const
const flush = (id: number) => ({ _tag: 'Flush', id }) as const

it.each([false, true])(
  'keeps undelivered cleanup in input order across every release and break order (tracing %s)',
  async (tracing) => {
    const report = await checkSchedules(
      async ({ gate, signal }) => {
        let calls = 0
        const trace = tracing ? createTrace({ signal }) : undefined
        const result = await retry(
          { attempts: 2, on: ['Busy'], signal: trace?.signal ?? signal },
          async function* (s) {
            if (++calls > 1) return yield* left(busy)
            const ready = Promise.withResolvers<void>()
            let started = 0
            for await (const _ of s.forkEach(
              [0, 1, 2],
              { concurrency: 3 },
              async function* (id, child) {
                if (id === 0) return id
                yield* child.acquire(() => id, {
                  async release() {
                    if (++started === 2) ready.resolve()
                    await gate(`flush ${id}`)
                    return left(flush(id))
                  },
                })
                return id
              },
            )) {
              await ready.promise
              await gate('break')
              break
            }
            return yield* left(busy)
          },
        )
        expectTypeOf(result).toEqualTypeOf<Exit<typeof busy, never>>()
        if (trace) assertTraceLifetimes(trace.snapshot())
        return { calls, result }
      },
      ({ calls, result }) =>
        calls === 1 &&
        isDeepStrictEqual(
          result,
          left(suppressed(rejected(flush(1)), [rejected(flush(2))])),
        )
          ? right(undefined)
          : left({ calls, result }),
    )
    expect(report).toEqual(right({ runs: 6 }))
  },
)

it('leaves delivered cleanup and discarded domain refusals to the consumer', async () => {
  const result = await scoped(async function* (s) {
    for await (const item of s.forkEach(
      [1, 2],
      { concurrency: 1 },
      async function* (id, w) {
        if (id === 2) return yield* left(busy)
        yield* w.acquire(() => id, { release: () => left(flush(id)) })
        return id
      },
    )) {
      expect(item.result).toEqual(left(flush(1)))
      await new Promise<void>((resolve) => setImmediate(resolve))
      break
    }
    return yield* right(1)
  })
  expect(result).toEqual(right(1))
})

it.each(['consume', 'select', 'forkEach', 'broadcast', 'lines'] as const)(
  '%s closes a suspended source before disposing its owner',
  async (path) => {
    const events: string[] = []
    async function* rows() {
      try {
        try {
          try {
            yield Uint8Array.of(65, 10)
            throw new Error('unexpected pull')
          } finally {
            events.push('inner')
            yield Uint8Array.of(66, 10)
            events.push('resumed')
          }
        } finally {
          events.push('outer')
          yield Uint8Array.of(67, 10)
        }
      } finally {
        events.push('closed')
      }
    }
    const result = await scoped(async function* (s) {
      yield* s.acquire(
        () => 1,
        () => {
          events.push('disposed')
        },
      )
      if (path === 'consume')
        return yield* consume(rows(), { each: () => left(busy) })
      if (path === 'lines')
        return yield* consume(lines(rows()), { each: () => left(busy) })
      if (path === 'broadcast') {
        yield* s.broadcast(
          rows,
          {
            one: async (items) => {
              for await (const _ of items) break
            },
          },
          { maxLag: 1 },
        )
      } else if (path === 'select') {
        for await (const _ of s.select({ rows })) break
      } else {
        for await (const _ of s.forkEach(rows(), { concurrency: 1 }, () =>
          right(1),
        ))
          break
      }
    })
    expect(events).toEqual(['inner', 'outer', 'closed', 'disposed'])
    expect(result).toEqual(
      path === 'consume' || path === 'lines' ? left(busy) : right(undefined),
    )
  },
)

it.each(['direct', 'layered', 'child', 'nested'] as const)(
  'preserves the close defect when cancellation interrupts %s consumption',
  async (path) => {
    const controller = new AbortController()
    async function* source() {
      try {
        yield Uint8Array.of(65, 10)
      } finally {
        // oxlint-disable-next-line no-unsafe-finally
        throw 'jam'
      }
    }
    async function* read(s: ScopeSignal) {
      const each = () => controller.abort('stop')
      const options = { signal: s, each }
      if (path === 'direct') return yield* consume(source(), options)
      return yield* consume(lines(source(), { signal: s }), options)
    }
    const outcome = await scoped(controller.signal, async function* (s) {
      if (path === 'child') return yield* s.fork(read)
      if (path === 'nested') return yield* scoped(s, read)
      return yield* read(s)
    })
    expectTypeOf(outcome).toEqualTypeOf<Exit<StreamError, void>>()
    expect(outcome).toEqual(
      left(suppressed(aborted('stop'), [rejected('jam')])),
    )
  },
)

it('preserves the source receiver and reason through every suspended return', async () => {
  const reasons: unknown[] = []
  const iterator: AsyncIterator<number> = {
    async next() {
      return { done: false, value: 1 }
    },
    async return(reason) {
      expect(this).toBe(iterator)
      reasons.push(reason)
      if (reasons.length === 1) return { value: 2 }
      if (reasons.length === 2) return { done: false, value: 3 }
      throw 'jam'
    },
  }
  const source = { [Symbol.asyncIterator]: () => iterator }
  const result = await consume(source, { each: () => left(busy) })
  expect(reasons).toEqual([busy, busy, busy])
  expect(result).toMatchObject({
    error: {
      _tag: 'StreamReadError',
      cause: { error: 'jam', suppressed: busy },
    },
  })
})

it('does not turn a late refusal or echoed abort into a second defect', async () => {
  for (const mode of ['refusal', 'echo'] as const) {
    const parent = new AbortController()
    const result = await scoped(parent.signal, async function* (s) {
      async function* rows() {
        try {
          yield 1
        } finally {
          // oxlint-disable-next-line no-unsafe-finally
          if (mode === 'echo') throw s.reason
        }
      }
      return yield* consume(rows(), {
        signal: s,
        each() {
          parent.abort('stop')
          return mode === 'refusal' ? left(busy) : undefined
        },
      })
    })
    expect(result).toEqual(left(aborted('stop')))
  }
})

it.each(['return', 'dispose', 'scope', 'abort'] as const)(
  'retains a buffered failed release on %s and never delivers after close',
  async (mode) => {
    const parent = new AbortController()
    const result = await scoped(parent.signal, async function* (s) {
      const worker = s.forkEach(
        [0, 1],
        { concurrency: 1 },
        async function* (id, w) {
          if (id === 1)
            yield* w.acquire(() => id, { release: () => left(flush(id)) })
          return id
        },
      )
      await worker.next()
      await new Promise<void>((resolve) => setImmediate(resolve))
      if (mode === 'abort') parent.abort('stop')
      if (mode === 'return' || mode === 'dispose') {
        const end =
          mode === 'return' ? worker.return!() : worker[Symbol.asyncDispose]()
        expect((await worker.next()).done).toBe(true)
        await end
      }
      return yield* right(1)
    })
    expectTypeOf(result).toEqualTypeOf<Exit<never, number>>()
    const defect = rejected(flush(1))
    expect(result).toEqual(
      left(mode === 'abort' ? suppressed(aborted('stop'), [defect]) : defect),
    )
  },
)

it('keeps a delegated refusal primary when buffered release and source close both fail', async () => {
  function* rows() {
    try {
      try {
        yield 0
        yield 1
        yield 2
      } finally {
        yield 3
      }
    } finally {
      // oxlint-disable-next-line no-unsafe-finally
      throw 'reader'
    }
  }
  const result = await scoped(async function* (s) {
    for await (const _ of s.forkEach(
      rows(),
      { concurrency: 1 },
      async function* (id, w) {
        if (id === 1)
          yield* w.acquire(() => id, { release: () => left(flush(id)) })
        return id
      },
    )) {
      await new Promise<void>((resolve) => setImmediate(resolve))
      return yield* left(busy)
    }
  })
  expect(result).toEqual(
    left(suppressed(busy, [rejected(flush(1)), rejected('reader')])),
  )
})

// A callback can request shutdown before returning the very operation
// that shutdown must join. Hold that operation across an event loop turn.
it.each(['factory', 'pull', 'done', 'value', 'worker'] as const)(
  'owns work through reentrant forkEach shutdown from %s',
  async (point) => {
    const gate = Promise.withResolvers<void>()
    const events: string[] = []
    const job = scoped(async function* (s) {
      const handle = yield* s.acquire(
        (): { open: boolean } => ({ open: true }),
        (h) => {
          h.open = false
          events.push('release')
        },
      )
      let closing: Promise<unknown> | undefined
      function stop() {
        events.push('stop')
        closing = workers.return!().then(() => events.push('closed'))
      }
      const source: AsyncIterable<number> = {
        [Symbol.asyncIterator]() {
          if (point === 'factory') stop()
          return {
            async next() {
              events.push('pull')
              if (point === 'pull') stop()
              if (point === 'pull' || point === 'factory') await gate.promise
              events.push('pulled')
              return {
                get done() {
                  if (point === 'done') stop()
                  return false as const
                },
                get value() {
                  events.push('value')
                  if (point === 'value') stop()
                  return 1
                },
              }
            },
            async return() {
              events.push('source closed')
              return { done: true, value: undefined }
            },
          }
        },
      }
      const workers = s.forkEach(
        source,
        { concurrency: 1 },
        async (_, child) => {
          events.push('worker')
          child.addEventListener('abort', () => events.push('abort'))
          if (point === 'worker') stop()
          await gate.promise
          events.push(handle.open ? 'joined' : 'used after release')
          return right(1)
        },
      )
      await workers.next()
      await closing
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    const before = events.slice()
    gate.resolve()
    expect(await job).toEqual(right(undefined))
    const end = ['source closed', 'closed', 'release']
    if (point === 'factory') expect(events).toEqual(['stop', ...end])
    if (point === 'pull') {
      expect(before).toEqual(['pull', 'stop'])
      expect(events).toEqual(['pull', 'stop', 'pulled', ...end])
    }
    if (point === 'done')
      expect(events).toEqual(['pull', 'pulled', 'stop', ...end])
    if (point === 'value')
      expect(events).toEqual(['pull', 'pulled', 'value', 'stop', ...end])
    if (point === 'worker') {
      expect(before).toContain('abort')
      expect(before).not.toContain('closed')
      expect(events.slice(-3)).toEqual(['joined', 'closed', 'release'])
    }
  },
)

it.each(['throw', 'reject'] as const)(
  'keeps one pull failure on reentrant abort and %s before source close',
  async (mode) => {
    const parent = new AbortController()
    const source: AsyncIterable<number> = {
      [Symbol.asyncIterator]() {
        return {
          // oxlint-disable-next-line typescript/promise-function-async -- exercise synchronous throw too
          next() {
            parent.abort('stop')
            if (mode === 'throw') throw 'pull'
            return Promise.reject('pull')
          },
          async return() {
            throw 'close'
          },
        }
      },
    }
    const result = await scoped(parent.signal, async function* (s) {
      await s.forkEach(source, { concurrency: 1 }, () => right(1)).next()
      return yield* right(undefined)
    })
    expect(result).toEqual(
      left(suppressed(aborted('stop'), [rejected('pull'), rejected('close')])),
    )
  },
)

it.each(['success', 'echo', 'defect'] as const)(
  'honors cancellation while waiting for a builder’s final %s',
  async (mode) => {
    const parent = new AbortController()
    const pending = Promise.withResolvers<number>()
    const started = Promise.withResolvers<void>()
    const events: string[] = []
    const handle = resource(
      () => 1,
      () => {
        events.push('release')
      },
    )
    const description = resource(function* () {
      yield* handle
      started.resolve()
      return pending.promise
    })
    const job = scoped(parent.signal, async function* (s) {
      const value = yield* s.acquire(description)
      events.push('use')
      return value
    })
    expectTypeOf<Awaited<typeof job>>().toEqualTypeOf<Exit<never, number>>()
    await started.promise
    parent.abort('stop')
    if (mode === 'success') pending.resolve(42)
    else pending.reject(mode === 'echo' ? 'stop' : 'broken')
    const failure = aborted('stop')
    expect(await job).toEqual(
      left(
        mode === 'defect' ? suppressed(failure, [rejected('broken')]) : failure,
      ),
    )
    expect(events).toEqual(['release'])
  },
)

it.each(['echo', 'defect'] as const)(
  'handles a losing open that rejects with a cancellation %s',
  async (mode) => {
    const events: string[] = []
    const defect = { ...siblingSettled }
    const winner = resource(
      () => 42,
      () => {
        events.push('release')
      },
    )
    const loser = resource(
      async (signal): Promise<number> => {
        if (!signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true }),
          )
        events.push('cancel')
        throw mode === 'echo' ? signal.reason : defect
      },
      () => {},
    )
    const result = await scoped(async function* (s) {
      const value = yield* s.acquire(resource.first([winner, loser]))
      events.push('use')
      return value
    })
    expect(result).toEqual(mode === 'echo' ? right(42) : left(rejected(defect)))
    expect(events).toEqual(
      mode === 'echo' ? ['cancel', 'use', 'release'] : ['cancel', 'release'],
    )
  },
)

it.each(['descriptor', 'getter'] as const)(
  'does not open a selected source after its %s stops selection',
  async (point) => {
    const events: string[] = []
    const outcome = await scoped(async function* (s) {
      const inputs = new Proxy(
        {
          get rows() {
            events.push('get')
            if (point === 'getter') void selection.return!()
            return function open(): AsyncIterable<number> {
              events.push('open')
              throw new Error('opened after stop')
            }
          },
        },
        {
          getOwnPropertyDescriptor(target, key) {
            if (point === 'descriptor') void selection.return!()
            return Reflect.getOwnPropertyDescriptor(target, key)
          },
        },
      )
      const selection = s.select(inputs)
      return yield* right((await selection.next()).done)
    })
    expect(outcome).toEqual(right(true))
    expect(events).toEqual(point === 'getter' ? ['get'] : [])
  },
)

it('stops reading an iterator result when its done getter closes selection', async () => {
  const events: string[] = []
  const result = await scoped(async function* (s) {
    const selection = s.select({
      rows: (): AsyncIterable<number> => ({
        [Symbol.asyncIterator]() {
          return {
            async next() {
              return {
                get done() {
                  void selection.return!()
                  return false as const
                },
                get value() {
                  events.push('value')
                  return 1
                },
              }
            },
            async return() {
              events.push('close')
              return { done: true, value: undefined }
            },
          }
        },
      }),
    })
    return yield* right((await selection.next()).done)
  })
  expect(result).toEqual(right(true))
  expect(events).toEqual(['close'])
})

it.each(['factory', 'iterator'] as const)(
  'joins the broadcast source without pulling if its %s aborts',
  async (point) => {
    const parent = new AbortController()
    const events: string[] = []
    function source(): AsyncIterable<number> {
      if (point === 'factory') parent.abort('stop')
      return {
        [Symbol.asyncIterator]() {
          if (point === 'iterator') parent.abort('stop')
          return {
            async next() {
              events.push('pull')
              return { done: true, value: undefined }
            },
            async return() {
              events.push('close')
              return { done: true, value: undefined }
            },
          }
        },
      }
    }
    const outcome = await scoped(parent.signal, async function* (s) {
      return yield* s.broadcast(source, { first }, { maxLag: 1 })
    })
    expect(outcome).toEqual(left(aborted('stop')))
    expect(events).toEqual(['close'])
  },
)

async function first<T>(items: AsyncIterable<T>) {
  for await (const item of items) return item
  return undefined
}

it('observes a broadcast value once and shares the same reference', async () => {
  let reads = 0
  function source(): AsyncIterable<{ id: number }> {
    return {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            if (reads) return { done: true, value: undefined }
            return {
              done: false,
              get value() {
                return { id: ++reads }
              },
            }
          },
        }
      },
    }
  }
  const outcome = await scoped(async function* (s) {
    return yield* s.broadcast(source, { a: first, b: first }, { maxLag: 1 })
  })
  expect(outcome).toEqual(right({ a: { id: 1 }, b: { id: 1 } }))
  if (outcome._tag === 'Right') expect(outcome.value.a).toBe(outcome.value.b)
  expect(reads).toBe(1)
})
