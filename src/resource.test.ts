import { expect, expectTypeOf, it } from 'vitest'

import {
  scoped,
  resource,
  right,
  left,
  ensure,
  type Exit,
  type Resource,
  type Rejected,
  type ScopeSignal,
} from './index.ts'
import { checkSchedules } from './testing.ts'

const busy = { _tag: 'Busy' } as const
const flush = { _tag: 'FlushFailed' } as const
const denied = { _tag: 'Denied' } as const
const rollback = { _tag: 'RollbackFailed' } as const

it('composes fresh dependent acquisitions in the existing scope', async () => {
  const events: string[] = []
  const db = resource(
    async () => {
      events.push('open')
      return 42
    },
    {
      release: (id) => {
        expectTypeOf(id).toEqualTypeOf<42>()
        events.push('close')
        return right(undefined)
      },
    },
  )
  const tx = resource(function* () {
    const id = yield* db
    return yield* resource(
      () => id + 1,
      () => {
        events.push('rollback')
      },
    )
  })
  const pair = resource(function* () {
    return { first: yield* tx, second: yield* tx }
  })
  expect(events).toEqual([])
  const result = await scoped(async function* (s) {
    const value = yield* s.acquire(pair)
    events.push('body')
    return value
  })
  expectTypeOf(result).toEqualTypeOf<
    Exit<never, { first: number; second: number }>
  >()
  expect(result).toEqual(right({ first: 43, second: 43 }))
  expect(events).toEqual([
    'open',
    'open',
    'body',
    'rollback',
    'close',
    'rollback',
    'close',
  ])
})

it('preserves primary and secondary tags through partial acquisition and guard failure', async () => {
  const run = async (mode: string) => {
    const db = resource(() => (mode === 'busy' ? left(busy) : right(1)), {
      release: () => left(flush),
    })
    const tx = resource(function* () {
      const id = yield* db
      yield* ensure(mode !== 'guard', () => denied)
      return yield* resource(
        () => (mode === 'partial' ? left(denied) : right(id + 1)),
        { release: async () => left(rollback) },
      )
    })
    expectTypeOf(tx).toEqualTypeOf<
      Resource<
        typeof busy | typeof denied | Rejected,
        number,
        typeof flush | typeof rollback
      >
    >()
    return scoped(async function* (s) {
      return yield* s.acquire(tx)
    })
  }
  const success = await run('ok')
  expectTypeOf(success).toEqualTypeOf<
    Exit<
      typeof busy | typeof denied,
      number,
      unknown,
      unknown,
      typeof flush | typeof rollback
    >
  >()
  expect(success).toEqual(
    left({ _tag: 'Suppressed', error: flush, suppressed: [rollback] }),
  )
  for (const mode of ['guard', 'partial'])
    expect(await run(mode)).toEqual(
      left({ _tag: 'Suppressed', error: denied, suppressed: [flush] }),
    )
  expect(await run('busy')).toEqual(left(busy))
})

it('keeps plain generator delegation available and balances every cancellation cut', async () => {
  const report = await checkSchedules(
    async ({ gate, abort, signal }) => {
      const events: string[] = []
      const connection = resource(
        async () => {
          await gate('open')
          events.push('open')
          return 1
        },
        () => {
          events.push('close')
        },
      )
      const pair = resource(function* () {
        const id = yield* connection
        return yield* resource(
          async () => {
            await gate('begin')
            events.push('begin')
            return id
          },
          () => {
            events.push('end')
          },
        )
      })
      async function* use(s: ScopeSignal) {
        return yield* s.acquire(pair)
      }
      const cancel = gate('cancel').then(() => abort('stop'))
      const result = await scoped(signal, use)
      await cancel
      return { events, result }
    },
    ({ events }) =>
      ensure(
        ['open,close', 'open,begin,end,close'].includes(events.join()),
        () => ({ _tag: 'Leak', events }),
      ),
  )
  expect(report).toEqual(right({ runs: 3 }))
})

it('unwinds a description once on failure and catches a broken builder', async () => {
  const effects: string[] = []
  const base = resource(
    () => 1,
    () => {
      effects.push('release')
    },
  )
  const recipe = resource(function* () {
    try {
      yield* base
      return yield* resource(
        () => left(busy),
        () => {
          effects.push('unreachable')
        },
      )
    } finally {
      effects.push('finally')
    }
  })
  expect(
    await scoped(async function* (s) {
      return yield* s.acquire(recipe)
    }),
  ).toEqual(left(busy))
  expect(effects).toEqual(['finally', 'release'])
  const defect = resource(function* () {
    yield* base
    throw busy
  })
  expect(
    await scoped(async function* (s) {
      return yield* s.acquire(defect)
    }),
  ).toEqual(left({ _tag: 'Rejected', cause: busy }))
  expect(effects).toEqual(['finally', 'release', 'release'])
})

it('delegates a saved builder to a fresh owner after its creator exits', async () => {
  let builds = 0
  const item = resource(function* () {
    builds++
    const id = yield* resource(
      () => 1,
      () => {},
    )
    if (builds !== 1) return yield* left(busy)
    return id
  })
  const read = async function* (s: ScopeSignal) {
    return yield* s.acquire(item)
  }
  const result = await scoped(read)
  expectTypeOf(result).toEqualTypeOf<Exit<typeof busy, 1>>()
  expect(result).toEqual(right(1))
  const saved = await scoped(async function* (s) {
    yield* right(undefined)
    return s.acquire(item)
  })
  if (saved._tag === 'Left') throw new Error('Unexpected failure')
  expect(builds).toBe(1)
  expect(
    await scoped(async function* () {
      return yield* saved.value
    }),
  ).toEqual(left(busy))
  expect(builds).toBe(2)
})

it('awaits the final value at the async acquisition boundary', async () => {
  const item = resource(function* () {
    const id = yield* resource(
      () => 1,
      () => {},
    )
    return Promise.resolve(id)
  })
  const result = await scoped(async function* (s) {
    const value = yield* s.acquire(item)
    expectTypeOf(value).toEqualTypeOf<1>()
    return value
  })
  expect(result).toEqual(right(1))
})

it('isolates overlapping uses of a shared leaf and nested builder', async () => {
  const first = Promise.withResolvers<number>()
  const released: number[] = []
  let calls = 0
  const leaf = resource(
    (): Promise<number> | number => (++calls === 1 ? first.promise : 2),
    (id) => {
      released.push(id)
    },
  )
  const nested = resource(function* () {
    return yield* leaf
  })
  const pair = resource(function* () {
    return [yield* nested, yield* leaf]
  })
  const run = async function* (s: ScopeSignal) {
    return yield* s.acquire(pair)
  }
  const pending = scoped(run)
  expect(await scoped(run)).toEqual(right([2, 2]))
  expect(released).toEqual([2, 2])
  first.resolve(1)
  expect(await pending).toEqual(right([1, 2]))
  expect(released).toEqual([2, 2, 2, 1])
})

it('keeps a standalone leaf lazy and preserves its typed release failure', async () => {
  let opened = 0
  const leaf = resource(() => ++opened, { release: () => left(flush) })
  const result = await scoped(async function* (s) {
    const operation = s.acquire(leaf)
    expect(opened).toBe(0)
    return yield* operation
  })
  expectTypeOf(result).toEqualTypeOf<
    Exit<typeof flush, number, unknown, unknown, typeof flush>
  >()
  expect(result).toEqual(left(flush))
  expect(opened).toBe(1)
})

it('opens disposable factories lazily in the owning scope, including shared and nested leaves', async () => {
  const events: string[] = []
  const file = resource((signal) => {
    expectTypeOf(signal).toEqualTypeOf<ScopeSignal>()
    events.push('open')
    return {
      id: 7,
      [Symbol.dispose]() {
        events.push('close')
      },
    }
  }).shared()
  const db = resource(async (signal) => {
    if (signal.aborted) return left(busy)
    events.push('connect')
    return right({
      db: 'west',
      async [Symbol.asyncDispose]() {
        events.push('disconnect')
      },
    })
  })
  const pair = resource(function* () {
    const first = yield* file
    const second = yield* db
    return [first.id, second.db] as const
  })
  expect(events).toEqual([])
  const result = await scoped(async function* (s) {
    const pairResult = yield* s.acquire(pair)
    expect((yield* s.acquire(file)).id).toBe(7)
    return pairResult
  })
  expectTypeOf(result).toEqualTypeOf<
    Exit<typeof busy, readonly [number, string]>
  >()
  expect(result).toEqual(right([7, 'west']))
  expect(events).toEqual(['open', 'connect', 'disconnect', 'close'])
})

it('disposes late results even when the factory itself requests cancellation', async () => {
  for (const nested of [true, false]) {
    const controller = new AbortController()
    const events: string[] = []
    const file = resource(() => {
      controller.abort('stop')
      return {
        [Symbol.dispose]() {
          events.push('released')
        },
      }
    })
    const description = nested
      ? resource(function* () {
          return yield* file
        })
      : file
    const result = await scoped(controller.signal, async function* (s) {
      yield* s.acquire(description)
      events.push('used')
    })
    expect(result).toEqual(left({ _tag: 'Aborted', reason: 'stop' }))
    expect(events).toEqual(['released'])
  }
})

it('retains the failure from an unopened disposable and cleans up successful peers', async () => {
  const events: string[] = []
  const opened = resource(() => ({
    [Symbol.dispose]() {
      events.push('sync')
    },
    async [Symbol.asyncDispose]() {
      events.push('async')
    },
  }))
  const deniedFile = resource(async () => left(denied))
  const result = await scoped(async function* (s) {
    return yield* s.acquire(resource([opened, deniedFile]))
  })
  expect(result).toEqual(left(denied))
  expect(events).toEqual(['async'])
})

it('turns a throwing disposable factory into a failed acquisition and closes earlier leaves', async () => {
  let closed = false
  const handle = resource(() => ({
    [Symbol.dispose]() {
      closed = true
    },
  }))
  const broken = resource((): Disposable => {
    throw 'broken'
  })
  const pair = resource(function* () {
    yield* handle
    return yield* broken
  })
  const result = await scoped(async function* (s) {
    return yield* s.acquire(pair)
  })
  expect(result).toEqual(left({ _tag: 'Rejected', cause: 'broken' }))
  expect(closed).toBe(true)
})

it('awaits a promise inside a successful description while cleanup receives the original payload', async () => {
  const pending = Promise.resolve(42)
  const releases: Promise<number>[] = []
  const leaf = resource(
    () => right(pending),
    (payload) => {
      releases.push(payload)
    },
  )
  const shared = leaf.shared()
  const result = await scoped(async function* (s) {
    const single = yield* s.acquire(leaf)
    const pair = yield* s.acquire(resource([shared, shared]))
    return [single, ...pair] as const
  })
  expectTypeOf(result).toEqualTypeOf<
    Exit<never, readonly [number, number, number]>
  >()
  expect(result).toEqual(right([42, 42, 42]))
  expect(releases).toHaveLength(2)
  expect(releases[0]).toBe(pending)
  expect(releases[1]).toBe(pending)
})

it('keeps a manually pulled request separate from the shared handle', async () => {
  let opened = 0
  const leaf = resource(
    () => ++opened,
    () => {},
  ).shared()
  const result = await scoped(async function* (s) {
    const first = await s.acquire(leaf)[Symbol.asyncIterator]().next()
    expect(first.done).toBe(false)
    expect(opened).toBe(0)
    const handle = yield* s.acquire(leaf)
    expect(handle).toBe(1)
    return yield* s.acquire(leaf)
  })
  expect(result).toEqual(right(1))
  expect(opened).toBe(1)
})

it('opens a description on each delegation and scopes sharing to each child', async () => {
  let opened = 0
  const released: number[] = []
  const file = resource(
    () => ++opened,
    (id) => {
      released.push(id)
    },
  )
  const cache = file.shared()
  const read = async function* () {
    const first = yield* cache
    await Promise.resolve()
    expect(yield* cache).toBe(first)
    return [first, yield* file, yield* file] as const
  }
  const result = await scoped(async function* (s) {
    return yield* s.forkAll([read, read])
  })
  expectTypeOf(result).toEqualTypeOf<
    Exit<
      never,
      [readonly [number, number, number], readonly [number, number, number]]
    >
  >()
  if (result._tag === 'Left') throw result.error
  expect(new Set(result.value.flat()).size).toBe(6)
  expect(released.toSorted((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6])
})

it.each([false, true])(
  'preserves typed failures through nested sync and async builders (busy %s)',
  async (refused) => {
    const events: string[] = []
    const file = resource(() => right(42 as const), {
      release: () => {
        events.push('close')
        return left(flush)
      },
    })
    const asyncLease = resource(async function* () {
      const id = yield* file
      expectTypeOf(id).toEqualTypeOf<42>()
      if (await Promise.resolve(refused)) return yield* left(busy)
      return id
    })
    const syncLease = resource(function* () {
      return yield* asyncLease
    })
    const result = await scoped(async function* () {
      return yield* resource(async function* () {
        return yield* syncLease
      })
    })
    expectTypeOf(result).toEqualTypeOf<
      Exit<typeof busy, 42, unknown, unknown, typeof flush>
    >()
    expect(result).toEqual(
      refused
        ? left({ _tag: 'Suppressed', error: busy, suppressed: [flush] })
        : left(flush),
    )
    expect(events).toEqual(['close'])
  },
)

it('can acquire an async generator as disposable data without running it as a builder', async () => {
  const events: string[] = []
  async function* rows() {
    try {
      yield 42
    } finally {
      events.push('closed')
    }
  }
  const source = resource(() => right(rows()))
  const result = await scoped(async function* () {
    const stream = yield* source
    expectTypeOf(stream).toEqualTypeOf<ReturnType<typeof rows>>()
    return (await stream.next()).value
  })
  expect(result).toEqual(right(42))
  expect(events).toEqual(['closed'])
})
