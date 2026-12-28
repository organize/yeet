import { expect, expectTypeOf, it } from 'vitest'

import { attempt, either, left, right, capture, type Either } from './flow.ts'
import {
  acquire,
  deadline,
  resource,
  retry,
  type Timeout,
  attempt as rootAttempt,
  scoped,
  type Rejected,
  type Exit,
} from './index.ts'

it('starts exactly once per delegation and unwraps sync and async values', async () => {
  let calls = 0
  const operation = attempt(() => ++calls)
  expect(calls).toBe(0)
  expect(rootAttempt).toBe(attempt)
  const result = await either(async function* () {
    const first = yield* operation
    const second = yield* operation
    const third = yield* attempt(async () => 3)
    return first + second + third
  })
  expectTypeOf(result).toEqualTypeOf<Either<Rejected, number>>()
  expect(result).toMatchObject({ _tag: 'Right', value: 6 })
  expect(calls).toBe(2)
})

it('maps a synchronous throw, infers the tag, and unwinds the generator', async () => {
  const events: string[] = []
  const result = await either(async function* () {
    try {
      const read = (): number => {
        throw 'offline'
      }
      const value = yield* attempt(read, (cause) => {
        events.push('map')
        return { _tag: 'Offline', cause }
      })
      events.push('continued')
      return value
    } finally {
      events.push('close')
    }
  })
  expectTypeOf(result).toEqualTypeOf<
    Either<
      Rejected | { readonly _tag: 'Offline'; readonly cause: unknown },
      number
    >
  >()
  expect(result).toMatchObject({
    _tag: 'Left',
    error: { _tag: 'Offline', cause: 'offline' },
  })
  expect(events).toEqual(['map', 'close'])
})

it('captures rejected promises and thenables with throwing accessors', async () => {
  const cause = new Error('offline')
  for (const work of [
    async () => {
      throw cause
    },
    () => ({
      // oxlint-disable-next-line unicorn/no-thenable
      get then(): never {
        throw cause
      },
    }),
  ]) {
    const result = await either(async function* () {
      return yield* attempt<unknown>(work)
    })
    expect(result).toMatchObject({
      _tag: 'Left',
      error: { _tag: 'Rejected', cause },
    })
  }
})

it('preserves a mapped failure when scope teardown also fails', async () => {
  const defect = new Error('rollback')
  const result = await scoped(async function* () {
    yield* acquire(
      () => 1,
      () => {
        throw defect
      },
    )
    return yield* attempt(
      async (): Promise<string> => {
        throw new Error('busy')
      },
      () => ({ _tag: 'Busy' }),
    )
  })
  expectTypeOf(result).toEqualTypeOf<Exit<{ readonly _tag: 'Busy' }, string>>()
  expect(result).toMatchObject({
    _tag: 'Left',
    error: {
      _tag: 'Suppressed',
      error: { _tag: 'Busy' },
      suppressed: [{ cause: { _tag: 'Rejected', cause: defect } }],
    },
  })
})

it('propagates returned failures by identity and captures mapper defects', async () => {
  const miss = left('missing')
  const hit = await either(async function* () {
    const outcome = yield* attempt(
      () => miss,
      () => {
        throw new Error('unused')
      },
    )
    return { outcome }
  })
  expect(hit).toBe(miss)

  const defect = new Error('mapper')
  expect(
    await either(async function* () {
      return yield* attempt(
        () => {
          throw new Error('original')
        },
        () => {
          throw defect
        },
      )
    }),
  ).toMatchObject({ error: { _tag: 'Rejected', cause: defect } })
})

it('captures mapper defects on direct iteration and finishes without re-running', async () => {
  const step = attempt(
    async () => {
      throw 'source'
    },
    () => {
      throw 'mapper'
    },
  )
  const cursor = step[Symbol.asyncIterator]()
  expect(await cursor.next()).toMatchObject({
    done: false,
    value: { _tag: 'Left', error: { _tag: 'Rejected', cause: 'mapper' } },
  })
  expect(await cursor.next()).toEqual({ done: true, value: undefined })
})

it('keeps returned domain errors distinct from mapped rejections', async () => {
  const dispute = left({ _tag: 'DisputedFare', due: 1201 })
  const issue = async (paid: boolean) => (paid ? right(1201) : dispute)

  for (const paid of [true, false]) {
    const result = await either(async function* () {
      const cents = yield* attempt(
        async () => issue(paid),
        () => ({ _tag: 'ReceiptLost' }),
      )
      expectTypeOf(cents).toEqualTypeOf<1201>()
      return cents + 1
    })
    expectTypeOf(result).toEqualTypeOf<
      Either<
        | Rejected
        | { readonly _tag: 'ReceiptLost' }
        | { readonly _tag: 'DisputedFare'; readonly due: 1201 },
        number
      >
    >()
    if (paid) expect(result).toEqual(right(1202))
    else expect(result).toBe(dispute)
  }
})

it('preserves one live outcome layer and leaves tagged data alone', async () => {
  const data = { _tag: 'Left', error: 'serialized' } as const
  const nested = right(left('deliberate'))
  for (const value of [right(42), left('missing'), nested]) {
    expect(capture(() => value)).toBe(value)
    expect(
      // @ts-expect-error untyped callers keep the legacy outcome identity
      either(function* () {
        yield* right(undefined)
        return value
      }),
    ).toBe(value)
    expect(
      // @ts-expect-error generator returns are data in typed flows
      await scoped(async function* () {
        yield* right(undefined)
        return value
      }),
    ).toBe(value)
  }
  const result = await either(async function* () {
    const saved = yield* attempt(() => nested)
    const raw = yield* attempt(() => data)
    return { saved, raw }
  })
  expectTypeOf(result).toEqualTypeOf<
    Either<Rejected, { saved: typeof nested.value; raw: typeof data }>
  >()
  expect(result).toEqual(right({ saved: nested.value, raw: data }))
  expect(
    either(function* () {
      yield* right(1)
      return data
    }),
  ).toEqual(right(data))
})

it('observes an eager rejection before delegation and maps it once', async () => {
  const seen: unknown[] = []
  const step = attempt(Promise.reject<number>('late'), (cause) => {
    seen.push(cause)
    return { _tag: 'Offline', cause }
  })
  await Promise.resolve()
  expect(seen).toEqual(['late'])
  const read = async () =>
    either(async function* () {
      return yield* step
    })
  const first = await read()
  expectTypeOf(first).toEqualTypeOf<
    Either<
      Rejected | { readonly _tag: 'Offline'; readonly cause: unknown },
      number
    >
  >()
  expect(first).toEqual(left({ _tag: 'Offline', cause: 'late' }))
  expect(await read()).toBe(first)
  expect(seen).toHaveLength(1)
})

it('shares a single thenable observation and preserves a fulfilled domain error', async () => {
  const miss = left('missing')
  let reads = 0
  const pending = {
    // oxlint-disable-next-line unicorn/no-thenable
    get then() {
      reads++
      const promise = Promise.resolve(miss)
      return promise.then.bind(promise)
    },
  }
  const step = attempt(pending, () => 'offline' as const)
  const result = await either(async function* () {
    const n = yield* attempt(Promise.resolve(right(42)))
    expectTypeOf(n).toEqualTypeOf<42>()
    return yield* step
  })
  expectTypeOf(result).toEqualTypeOf<
    Either<Rejected | 'missing' | 'offline', never>
  >()
  expect(result).toBe(miss)
  expect(reads).toBe(1)
})

it('isolates overlapping cursors while sharing an eager operation', async () => {
  let starts = 0
  const deferred = Promise.withResolvers<number>()
  const operation = attempt(async () => {
    starts++
    return deferred.promise
  })
  const shared = attempt(deferred.promise)
  const cursors = [operation, operation, shared, shared].map((step) =>
    step[Symbol.asyncIterator](),
  )
  const pending = cursors.map(async (cursor) => cursor.next())
  expect(starts).toBe(2)
  for (const cursor of cursors)
    expect(await cursor.next()).toEqual({ done: true, value: undefined })
  deferred.resolve(42)
  for (const result of await Promise.all(pending))
    expect(result).toEqual({ done: true, value: 42 })
  expect(starts).toBe(2)
})

it('keeps literal thunk results without freezing mutable payloads', async () => {
  const result = await scoped(async function* () {
    const box = yield* attempt(() => ({ items: [1] }))
    box.items.push(2)
    if (box.items.length !== 2) return 'empty'
    return yield* attempt(() => 'ready')
  })
  expectTypeOf(result).toEqualTypeOf<Exit<never, 'ready' | 'empty'>>()
  expect(result).toEqual(right('ready'))
})

// DOM Body.json() has this signature even in a strict application.
const readJson = (): Promise<any> => Promise.resolve({ retryAfter: 20 })
const unreadable = () => ({ _tag: 'Unreadable' }) as const

it('contains untyped JSON before it reaches deadline and retry inference', async () => {
  function send(signal: AbortSignal) {
    return deadline({ signal, ms: 500 }, async function* () {
      const body = yield* attempt(readJson, unreadable)
      expectTypeOf(body).toBeUnknown()
      if (!body) return yield* left({ _tag: 'Backlogged', retryAfter: 20 })
      return 'OK'
    })
  }
  const result = await retry(send, {
    attempts: 2,
    on: {
      Backlogged: (e) => {
        expectTypeOf(e.retryAfter).toEqualTypeOf<20>()
        return e.retryAfter
      },
      Timeout: () => 10,
    },
  })
  expectTypeOf(result).toEqualTypeOf<
    Exit<
      | ReturnType<typeof unreadable>
      | Timeout
      | { readonly _tag: 'Backlogged'; readonly retryAfter: 20 },
      'OK'
    >
  >()
  expect(result).toEqual(right('OK'))
})

it('treats untyped data consistently across eager and lazy operations', async () => {
  type Result = Either<Rejected | ReturnType<typeof unreadable>, unknown>
  const promise = readJson()
  expectTypeOf(await capture(promise, unreadable)).toEqualTypeOf<Result>()
  expectTypeOf(await capture(readJson, unreadable)).toEqualTypeOf<Result>()
  const readSync: () => any = () => 1
  expectTypeOf(await capture(readSync, unreadable)).toEqualTypeOf<Result>()
  const result = await either(async function* () {
    const raw = yield* attempt(readSync, unreadable)
    expectTypeOf(raw).toBeUnknown()
    return yield* attempt(promise, unreadable)
  })
  expectTypeOf(result).toEqualTypeOf<Result>()
  expect(result).toEqual(right({ retryAfter: 20 }))
})

it('keeps acquisition and release data unknown and retains typed failures', async () => {
  const lease = resource(readJson, (value) => {
    expectTypeOf(value).toBeUnknown()
  })
  const result = await scoped(async function* () {
    const a = yield* lease
    const b = yield* acquire(readJson, (value) => {
      expectTypeOf(value).toBeUnknown()
    })
    expectTypeOf(a).toBeUnknown()
    expectTypeOf(b).toBeUnknown()
    return yield* attempt(async () => left({ _tag: 'Denied' }))
  })
  expectTypeOf(result).toEqualTypeOf<Exit<{ readonly _tag: 'Denied' }, never>>()
  expect(result).toEqual(left({ _tag: 'Denied' }))
})
