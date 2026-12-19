import { expect, expectTypeOf, it } from 'vitest'

import {
  left,
  right,
  scoped,
  resource,
  retry,
  type Exit,
  type Resource,
  type ScopeSignal,
} from './index.ts'
import { checkSchedules } from './testing.ts'

it('opens a diamond once, lets both branches run, and closes dependents first', async () => {
  const events: string[] = []
  const db = resource(
    () => {
      events.push('db')
      return { id: 42 }
    },
    () => {
      events.push('-db')
    },
  ).shared()
  const barrier = Promise.withResolvers<void>()
  let started = 0
  function service(name: string) {
    return resource(function* () {
      const connection = yield* db
      return yield* resource(
        async () => {
          events.push(name)
          if (++started === 2) barrier.resolve()
          await barrier.promise
          return connection
        },
        () => {
          events.push(`-${name}`)
        },
      )
    })
  }
  const graph = resource({ reader: service('read'), writer: service('write') })
  expect(events).toEqual([])
  expect(db.shared()).toBe(db)
  const result = await scoped(async function* (s) {
    const { reader, writer } = yield* s.acquire(graph)
    const again = yield* s.acquire(db)
    events.push('body')
    return reader === writer && writer === again
  })
  expectTypeOf(result).toEqualTypeOf<Exit<never, boolean>>()
  expect(result).toEqual(right(true))
  expect(events).toEqual([
    'db',
    'read',
    'write',
    'body',
    '-write',
    '-read',
    '-db',
  ])
})

it('preserves positional types, typed cleanup, and a failure while a sibling is opening', async () => {
  const close = { _tag: 'Close' } as const
  const busy = { _tag: 'Busy' } as const
  const events: string[] = []
  const source = resource(
    async (s) => {
      await new Promise<void>((resolve) =>
        s.addEventListener('abort', () => resolve(), { once: true }),
      )
      events.push('opened')
      return 1 as const
    },
    {
      release: () => {
        events.push('closed')
        return left(close)
      },
    },
  ).shared()
  const graph = resource([
    source,
    source,
    resource(
      () => left(busy),
      () => {},
    ),
  ])
  expectTypeOf(graph).toEqualTypeOf<
    Resource<typeof busy, [1, 1, never], typeof close>
  >()
  const result = await scoped(async function* (s) {
    return yield* s.acquire(graph)
  })
  expectTypeOf(result).toEqualTypeOf<
    Exit<typeof busy, [1, 1, never], unknown, unknown, typeof close>
  >()
  expect(result).toEqual(
    left({ _tag: 'Suppressed', error: busy, suppressed: [close] }),
  )
  expect(events).toEqual(['opened', 'closed'])
})

it('keeps cache identity local to the wrapper, child scope and retry attempt', async () => {
  let id = 0
  const releases: number[] = []
  const source = resource(
    () => ++id,
    (n) => {
      releases.push(n)
    },
  )
  const a = source.shared()
  const b = source.shared()
  const graph = resource([a, a, b, source, source])
  const result = await retry(
    { attempts: 2, on: ['Busy'] },
    async function* (s) {
      const ids = yield* s.acquire(graph)
      if (ids[0] === 1) return yield* left({ _tag: 'Busy' })
      return [
        ids,
        yield* s.fork(async function* (child) {
          return yield* child.acquire(a)
        }),
      ]
    },
  )
  expect(result).toEqual(right([[5, 5, 6, 7, 8], 9]))
  expect(releases).toEqual([4, 3, 2, 1, 9, 8, 7, 6, 5])
})

it('detects cycles across concurrently started shared builders and unwinds both', async () => {
  const events: string[] = []
  const step = resource(
    () => 1,
    () => {
      events.push('close')
    },
  )
  const a: Resource<never, number> = resource(function* () {
    yield* step
    return yield* b
  }).shared()
  const b: Resource<never, number> = resource(function* () {
    yield* step
    return yield* a
  }).shared()
  const outcome = await scoped(async function* (s) {
    return yield* s.acquire(resource({ a, b }))
  })
  expect(outcome).toMatchObject({
    error: { _tag: 'Rejected', cause: expect.any(TypeError) },
  })
  expect(events).toEqual(['close', 'close'])
})

it('keeps symbol keys and own __proto__ data, and supports empty groups', async () => {
  const key = Symbol('key')
  const value = resource(
    () => 42,
    () => {},
  ).shared()
  const graph = resource({
    [key]: value,
    ['__proto__']: value,
    empty: resource([]),
  })
  const result = await scoped(async function* (s) {
    return yield* s.acquire(graph)
  })
  expect(result).toEqual(right({ [key]: 42, ['__proto__']: 42, empty: [] }))
})

it('checks cancellation at every opening and release across a shared dependency', async () => {
  const checked = await checkSchedules(
    async ({ signal, gate, abort }) => {
      const live: string[] = []
      let opens = 0
      let invalid = false
      function item(name: string) {
        return resource(
          async () => {
            await gate(`open ${name}`)
            if (name === 'db') opens++
            else if (!live.includes('db')) invalid = true
            live.push(name)
            return name
          },
          async () => {
            await gate(`close ${name}`)
            if (live.pop() !== name) invalid = true
          },
        )
      }
      const db = item('db').shared()
      function branch(name: string) {
        return resource(function* () {
          yield* db
          return yield* item(name)
        })
      }
      const graph = resource({ a: branch('a'), b: branch('b') })
      const run = scoped(signal, async function* (s: ScopeSignal) {
        return yield* s.acquire(graph)
      })
      await gate('disconnect')
      abort('gone')
      await run
      return { live, opens, invalid }
    },
    ({ live, opens, invalid }) =>
      live.length || opens !== 1 || invalid
        ? left('lifetime')
        : right(undefined),
  )
  expect(checked).toMatchObject({
    _tag: 'Right',
    value: { runs: 13 },
  })
})

it('closes suspended builders and retains a finalizer defect alongside a guard failure', async () => {
  const events: string[] = []
  const guard = resource(function* () {
    try {
      yield* resource(
        () => 1,
        () => {
          events.push('release')
        },
      )
      return yield* left({ _tag: 'Denied' })
    } finally {
      events.push('finally')
      // oxlint-disable-next-line no-unsafe-finally -- exercise a defective finalizer.
      throw new Error('unwind')
    }
  }).shared()
  const result = await scoped(async function* (s) {
    return yield* s.acquire(resource([guard, guard]))
  })
  expect(result).toMatchObject({
    error: {
      _tag: 'Suppressed',
      error: { _tag: 'Denied' },
      suppressed: [{ _tag: 'Rejected', cause: expect.any(Error) }],
    },
  })
  expect(events).toEqual(['finally', 'release'])
})

it('snapshots named inputs before starting branches and catches defective builders', async () => {
  let opens = 0
  const a = resource(
    () => ++opens,
    () => {},
  )
  const inputs = {
    a,
    get b(): typeof a {
      throw new Error('getter')
    },
  }
  const broken = resource(function* () {
    yield* a
    throw new Error('builder')
  })
  for (const graph of [resource(inputs), resource({ broken })]) {
    const result = await scoped(async function* (s) {
      return yield* s.acquire(graph)
    })
    expect(result).toMatchObject({
      error: { _tag: 'Rejected', cause: expect.any(Error) },
    })
  }
  expect(opens).toBe(1)
})

it('shares a composed value across concurrent acquire calls including a late reader', async () => {
  let opens = 0
  const releases: number[] = []
  const bundle = resource(function* () {
    const value = yield* resource(
      () => ++opens,
      (n) => {
        releases.push(n)
      },
    )
    return Promise.resolve({ value })
  }).shared()
  const outer = resource(function* () {
    const item = yield* bundle
    expectTypeOf(item).toEqualTypeOf<{ value: number }>()
    return item
  })
  const result = await scoped(async function* (s) {
    const [a, b] = await Promise.all([
      s.acquire(bundle)[Symbol.asyncIterator]().next(),
      s.acquire(outer)[Symbol.asyncIterator]().next(),
    ])
    const c = yield* s.acquire(bundle)
    return a.done && b.done && a.value === c && b.value === c
  })
  expect(result).toEqual(right(true))
  expect(releases).toEqual([1])
})
