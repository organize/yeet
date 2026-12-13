import { expect, expectTypeOf, it } from 'vitest'

import { attempt, either, left, right, capture, type Either } from './flow.ts'
import {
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
  const result = await scoped(async function* ({ signal }) {
    yield* signal.acquire(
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
      suppressed: [{ _tag: 'Rejected', cause: defect }],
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
      expectTypeOf(cents).toEqualTypeOf<number>()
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
      either(function* () {
        yield* right(undefined)
        return value
      }),
    ).toBe(value)
    expect(
      await scoped(async function* () {
        yield* right(undefined)
        return value
      }),
    ).toBe(value)
  }
  const result = await either(async function* () {
    const saved = yield* attempt(() => nested)
    const raw = yield* attempt(() => data)
    return right({ saved, raw })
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
