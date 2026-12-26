import { expect, expectTypeOf, it } from 'vitest'

import {
  either,
  isOutcome,
  left,
  capture,
  ensure,
  right,
  type Either,
  type Rejected,
} from './flow.ts'

it('infers delegated errors and closes a short-circuited flow', () => {
  const events: string[] = []
  const run = (n: number): Either<Rejected | 'Negative' | 'Zero', number> =>
    either(function* () {
      try {
        yield* ensure(n >= 0, () => 'Negative' as const)
        if (!n) return yield* left('Zero' as const)
        return yield* right(n)
      } finally {
        events.push('closed')
      }
    })
  expect(run(-1)).toMatchObject({ _tag: 'Left', error: 'Negative' })
  expect(run(0)).toMatchObject({ _tag: 'Left', error: 'Zero' })
  expect(run(1)).toMatchObject({ _tag: 'Right', value: 1 })
  expect(events).toHaveLength(3)
})

it('awaits async teardown and preserves captured and uncaught errors', async () => {
  const events: string[] = []
  const cause = new Error('offline')
  const result = await either(async function* () {
    try {
      return yield* await capture(Promise.reject(cause))
    } finally {
      await Promise.resolve()
      events.push('closed')
    }
  })
  expect(events).toEqual(['closed'])
  expect(result).toMatchObject({
    _tag: 'Left',
    error: { _tag: 'Rejected', cause },
  })
  expect(
    await either(async function* () {
      yield* right(1)
      throw cause
    }),
  ).toMatchObject({ error: { _tag: 'Rejected', cause } })
})

it('captures guard factory defects and completes exhausted Left iterators', () => {
  const fail = () => {
    throw 'factory'
  }
  for (const result of [
    ensure(false, fail),
    ensure(0, (item) => item > 0, fail),
  ]) {
    expect(result).toMatchObject({
      _tag: 'Left',
      error: { _tag: 'Rejected', cause: 'factory' },
    })
    const cursor = result[Symbol.iterator]()
    expect(cursor.next().value).toBe(result)
    expect(cursor.next()).toEqual({ done: true, value: undefined })
  }
})

it('checks live outcomes without reading a user tag or throwing on revoked proxies', () => {
  const serialized = {
    get _tag() {
      throw new Error('unexpected tag read')
    },
  }
  const proxy = Proxy.revocable({}, {})
  proxy.revoke()

  expect(isOutcome(proxy.proxy)).toBe(false)
  expect(isOutcome(serialized)).toBe(false)
  expect(isOutcome(right(42))).toBe(true)
  expect(isOutcome(left('missing'))).toBe(true)

  const result = either(function* () {
    yield* right(undefined)
    return serialized
  })
  expect(result._tag === 'Right' && result.value).toBe(serialized)
})

it('narrows a delegated value with a guard and keeps the original object', () => {
  type Item = { kind: 'receipt'; id: number } | { kind: 'draft' }
  const read = (item: Item) =>
    either(function* () {
      const receipt = yield* ensure(
        item,
        (x) => x.kind === 'receipt',
        (x) => ({ _tag: 'Unposted', item: x }),
      )
      expectTypeOf(receipt).toEqualTypeOf<{ kind: 'receipt'; id: number }>()
      return receipt
    })
  const receipt = { kind: 'receipt', id: 2 } as const
  const hit = read(receipt)
  expect(hit._tag === 'Right' && hit.value).toBe(receipt)
  expect(read({ kind: 'draft' })).toEqual(
    left({ _tag: 'Unposted', item: { kind: 'draft' } }),
  )
  const present = <T>(x: T) =>
    ensure(
      x,
      (item) => item != null,
      () => 'Missing',
    )
  expectTypeOf(present<unknown>).returns.toEqualTypeOf<
    Either<Rejected | 'Missing', NonNullable<unknown>>
  >()
})

it('captures guard defects and calls the error factory only on a failed check', () => {
  const calls: number[] = []
  const check = (n: number) =>
    ensure(
      n,
      (value) => {
        if (value < 0) throw 'predicate'
        return value > 0
      },
      (value) => {
        calls.push(value)
        throw 'factory'
      },
    )
  expect(check(1)).toEqual(right(1))
  expect(check(-1)).toEqual(left({ _tag: 'Rejected', cause: 'predicate' }))
  expect(check(0)).toEqual(left({ _tag: 'Rejected', cause: 'factory' }))
  expect(calls).toEqual([0])
})
