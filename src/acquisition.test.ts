import { expect, expectTypeOf, it } from 'vitest'

import { createTrace } from './diagnostics.ts'
import {
  aborted,
  rejected,
  suppressed,
  left,
  right,
  resource,
  scoped,
  type Exit,
  type ScopeSignal,
  type Either,
} from './index.ts'

const busy = { _tag: 'Busy' } as const
const flush = { _tag: 'Flush' } as const

const paths = [
  'direct',
  'description',
  'delegated',
  'async builder',
  'composed',
  'parallel',
  'shared',
] as const
type Path = (typeof paths)[number]

it.each([
  'ready',
  'refused',
  'thrown',
  'rejected',
  'cancelled',
  'late rejection',
  'echo',
] as const)(
  'agrees on ownership, inferred failures and trace events when %s',
  async (mode) => {
    async function run(path: Path) {
      const abort = new AbortController()
      const trace = createTrace({ signal: abort.signal })
      const events: string[] = []
      function open(): Either<typeof busy, 42> | Promise<never> {
        events.push('open')
        if (mode === 'refused') return left(busy)
        if (mode === 'thrown') throw 'broken'
        if (mode === 'echo') {
          abort.abort(busy)
          return Promise.reject(busy)
        }
        if (mode === 'cancelled' || mode === 'late rejection')
          abort.abort('stop')
        if (mode === 'rejected' || mode === 'late rejection')
          return Promise.reject('broken')
        return right(42 as const)
      }
      const release = {
        release(id: 42) {
          events.push(`release ${id}`)
          return left(flush)
        },
      }
      const db = resource(open, release)
      const composed = resource(function* () {
        return yield* db
      })
      const result = await scoped(trace.signal, async function* (s) {
        const id = yield* acquire(s)
        events.push(`use ${id}`)
        return id
      })
      async function* acquire(s: ScopeSignal) {
        switch (path) {
          case 'direct':
            return yield* s.acquire(open, release)
          case 'description':
            return yield* s.acquire(db)
          case 'delegated':
            return yield* db
          case 'async builder':
            return yield* resource(async function* () {
              return yield* db
            })
          case 'composed':
            return yield* s.acquire(composed)
          case 'shared':
            return yield* s.acquire(db.shared())
          case 'parallel':
            return (yield* s.acquire(resource([db])))[0]
        }
      }
      expectTypeOf(result).toEqualTypeOf<
        Exit<typeof busy, 42, unknown, unknown, typeof flush>
      >()
      const snapshot = trace.snapshot()
      expect(snapshot.pending).toEqual([])
      const operations = snapshot.events
        .filter((e) => e.kind === 'acquire' || e.kind === 'release')
        .map((e) => [e.kind, e.phase, e.tag])
      return { events, result, operations }
    }
    const direct = await run('direct')
    const failures = {
      ready: flush,
      refused: busy,
      thrown: rejected('broken'),
      rejected: rejected('broken'),
      echo: aborted(busy),
      cancelled: suppressed(aborted('stop'), [flush]),
      'late rejection': suppressed(aborted('stop'), [rejected('broken')]),
    }
    expect(direct.result).toEqual(left(failures[mode]))
    expect(direct.events).toEqual(
      mode === 'ready'
        ? ['open', 'use 42', 'release 42']
        : mode === 'cancelled'
          ? ['open', 'release 42']
          : ['open'],
    )
    for (const path of paths.slice(1))
      expect(await run(path), path).toEqual(direct)
  },
)

it.each(paths.filter((path) => path !== 'delegated'))(
  'cannot start the same %s acquisition twice during its own factory',
  async (path) => {
    let opens = 0
    let closes = 0
    let nested: Promise<IteratorResult<unknown>> | undefined
    const result = await scoped(async function* (s) {
      function open(): number {
        if (++opens === 1) nested = cursor[Symbol.asyncIterator]().next()
        return opens
      }
      const close = () => {
        closes++
      }
      const db = resource(open, close)
      const descriptions = {
        description: db,
        'async builder': resource(async function* () {
          return yield* db
        }),
        composed: resource(function* () {
          return yield* db
        }),
        parallel: resource([db]),
        shared: db.shared(),
      }
      const cursor =
        path === 'direct'
          ? s.acquire(open, close)
          : s.acquire(descriptions[path])
      return yield* cursor
    })
    expect(result).toEqual(right(path === 'parallel' ? [1] : 1))
    expect(await nested).toMatchObject({
      done: false,
      value: {
        _tag: 'Left',
        error: { _tag: 'Rejected', cause: expect.any(TypeError) },
      },
    })
    expect([opens, closes]).toEqual([1, 1])
  },
)

it.each(['return', 'throw'] as const)(
  'manual %s cannot start a leaf without a runner',
  async (stop) => {
    for (const direct of [true, false]) {
      let calls = 0
      const result = await scoped(async function* (s) {
        const open = () => ++calls
        const close = () => {}
        const step = direct
          ? s.acquire(open, close)
          : s.acquire(resource(open, close))
        const cursor = step[Symbol.asyncIterator]()
        const read = cursor.next()
        const interrupted =
          stop === 'return' ? cursor.return?.() : cursor.throw?.('stop')
        const second = cursor.next()
        const end = { done: true, value: undefined }
        expect(await read).toMatchObject({
          done: false,
          value: { _tag: 'Owned' },
        })
        expect(await second).toEqual(end)
        if (stop === 'return') expect(await interrupted).toEqual(end)
        else await expect(interrupted).rejects.toBe('stop')
        expect(calls).toBe(0)
        return yield* right('finished')
      })
      expect(result).toEqual(right('finished'))
      expect(calls).toBe(0)
    }
  },
)

it.each([false, true])(
  'preserves release order across mixed registrations (traced %s)',
  async (traced) => {
    const events: string[] = []
    const run = async function* (s: ScopeSignal) {
      yield* s.acquire(
        () => 1,
        async (id) => {
          await Promise.resolve()
          events.push(String(id))
        },
      )
      yield* s.acquire(
        () => 2,
        (id) => {
          events.push(String(id))
        },
      )
      yield* s.acquire(() => 3, {
        release: (id) => {
          events.push(String(id))
          return left(flush)
        },
      })
      yield* s.acquire(() => ({
        [Symbol.dispose]() {
          events.push('4')
        },
      }))
      yield* s.acquire(
        () => 5,
        (id) => {
          events.push(String(id))
        },
      )
      return yield* left(busy)
    }
    const outcome = traced
      ? await scoped(createTrace().signal, run)
      : await scoped(run)
    expectTypeOf(outcome).toEqualTypeOf<
      Exit<typeof busy, never, unknown, unknown, typeof flush>
    >()
    expect(events).toEqual(['5', '4', '3', '2', '1'])
    expect(outcome).toEqual(left(suppressed(busy, [flush])))
  },
)

it.each([false, true])(
  'joins every callback after throws and rejections (traced %s)',
  async (traced) => {
    const events: number[] = []
    const run = async function* (s: ScopeSignal) {
      yield* s.acquire(
        () => 1,
        (id) => {
          events.push(id)
          throw 'first'
        },
      )
      yield* s.acquire(
        () => 2,
        async (id) => {
          await Promise.resolve()
          events.push(id)
          throw 'second'
        },
      )
      yield* s.acquire(
        () => 3,
        (id) => {
          events.push(id)
          throw undefined
        },
      )
      return yield* left(busy)
    }
    const outcome = traced
      ? await scoped(createTrace().signal, run)
      : await scoped(run)
    expectTypeOf(outcome).toEqualTypeOf<Exit<typeof busy, never>>()
    expect(events).toEqual([3, 2, 1])
    expect(outcome).toEqual(
      left(
        suppressed(busy, [
          rejected('first'),
          rejected('second'),
          rejected(undefined),
        ]),
      ),
    )
  },
)
