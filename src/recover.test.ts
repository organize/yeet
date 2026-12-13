import { expect, expectTypeOf, it } from 'vitest'

import {
  aborted,
  left,
  recover,
  rejected,
  right,
  suppressed,
  type Rejected,
  type Either,
  type Exit,
} from './index.ts'

type Missing = { _tag: 'Missing'; id: number }
type Denied = { _tag: 'Denied'; reason: string }
type Input = Either<Missing | Denied | null, string>
function fallback(input: Input) {
  return recover(input, {
    Missing: (error) =>
      error.id ? right(error.id) : left({ _tag: 'Invalid' }),
  })
}

it('subtracts handled tags and adds handler outcomes', () => {
  expectTypeOf(fallback).returns.toEqualTypeOf<
    Either<
      Rejected | Denied | null | { readonly _tag: 'Invalid' },
      string | number
    >
  >()
  expect(fallback(left({ _tag: 'Missing', id: 1 }))).toEqual(right(1))
  expect(fallback(left({ _tag: 'Missing', id: 0 }))).toMatchObject({
    error: { _tag: 'Invalid' },
  })
  for (const input of [
    right('ok'),
    left(null),
    left({ _tag: 'Denied', reason: 'no' }),
  ])
    expect(fallback(input)).toBe(input)
  expectTypeOf(
    recover(left({ _tag: 'Missing', id: 1 }), { Missing: (e) => right(e.id) }),
  ).toEqualTypeOf<Either<Rejected, 1>>()
})

it('preserves cancellation, defects and wrapped domain errors by identity', () => {
  const missing: Missing = { _tag: 'Missing', id: 1 }
  function restore(input: Exit<Missing, string>) {
    return recover(input, { Missing: () => right('cached') })
  }
  for (const error of [
    aborted('stop'),
    rejected('offline'),
    suppressed(missing, [rejected('close')]),
  ]) {
    const input = left(error)
    expect(restore(input)).toBe(input)
    const handlers = {
      Rejected: () => right(1),
      Aborted: () => right(1),
      Suppressed: () => right(1),
    }
    // @ts-expect-error infrastructure errors cannot be handled even with a matching key
    expect(recover(input, handlers)).toBe(input)
  }
  const input = left({ _tag: 'toString' })
  expect(recover(input, {})).toBe(input)
  // @ts-expect-error misspelled tag
  recover(left(missing), { Missing: () => right(1), Misprint: () => right(2) })
})

it('narrows multiple handlers and dispatches only once', () => {
  function translate(input: Input) {
    return recover(input, {
      Missing: (e) => left({ _tag: 'Denied', reason: String(e.id) }),
      Denied: (e) => right(e.reason),
    })
  }
  expectTypeOf(translate).returns.toEqualTypeOf<
    Either<
      Rejected | null | { readonly _tag: 'Denied'; readonly reason: string },
      string
    >
  >()
  expect(translate(left({ _tag: 'Missing', id: 7 }))).toMatchObject({
    error: { _tag: 'Denied', reason: '7' },
  })
  expect(translate(left({ _tag: 'Denied', reason: 'offline' }))).toEqual(
    right('offline'),
  )
})

it('retains both possible errors when the handler map is chosen dynamically', () => {
  const byId = { Missing: (error: Missing) => right(error.id) }
  const byReason = {
    Denied: (error: Denied) => left({ _tag: 'Blocked', reason: error.reason }),
  }
  function choose(input: Input, handlers: typeof byId | typeof byReason) {
    return recover(input, handlers)
  }
  expectTypeOf(choose).returns.toEqualTypeOf<
    Either<
      | Rejected
      | Missing
      | Denied
      | null
      | { readonly _tag: 'Blocked'; readonly reason: string },
      string | number
    >
  >()
  const missing = left({ _tag: 'Missing', id: 7 })
  expect(choose(missing, byReason)).toBe(missing)
  expect(choose(missing, byId)).toEqual(right(7))
})
