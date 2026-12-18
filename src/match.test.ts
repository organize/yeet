import { expect, expectTypeOf, it } from 'vitest'

import {
  match,
  recover,
  right,
  left,
  rejected,
  type Either,
  type Rejected,
} from './index.ts'

type Missing = { _tag: 'Missing'; id: number }
type Denied = { _tag: 'Denied'; reason: string }
type Decision = Either<Missing | Denied | Rejected, string>
function render(result: Decision) {
  return match(result, {
    Right: (receipt) => receipt.length,
    Missing: (error) => error.id,
    Denied: (error) => error.reason,
    Rejected: (error) => error.cause === null,
  })
}

it('infers each branch and returns the selected value unchanged', () => {
  expectTypeOf(render).returns.toEqualTypeOf<number | string | boolean>()
  expect(render(right('ok'))).toBe(2)
  expect(render(left({ _tag: 'Missing', id: 42 }))).toBe(42)
  expect(render(left({ _tag: 'Denied', reason: 'no' }))).toBe('no')
  expect(render(left(rejected(null)))).toBe(true)
  expect(
    match(left({ _tag: 'toString' }), {
      Right: () => false,
      toString: () => true,
    }),
  ).toBe(true)
})

it('matches only the errors remaining after recovery', () => {
  const read = (result: Decision) =>
    match(recover(result, { Missing: () => right(0) }), {
      Right: (value) => value,
      Denied: ({ reason }) => reason,
      Rejected: () => null,
    })
  expectTypeOf(read).returns.toEqualTypeOf<string | number | null>()
  expect(read(left({ _tag: 'Missing', id: 1 }))).toBe(0)
})

it('uses only the selected branch even with dynamic handlers', () => {
  function typeChecks(
    input: Decision,
    open: Either<{ _tag: string }, number>,
    untagged: Either<string, number>,
  ) {
    const cases = { Right: () => 1, Missing: () => 2, Denied: () => 3 }
    // @ts-expect-error missing Rejected
    match(input, cases)
    // @ts-expect-error unknown tag
    match(input, { ...cases, Rejected: () => 4, Typo: () => 5 })
    // @ts-expect-error open tag sets cannot be exhaustive
    match(open, cases)
    // @ts-expect-error Right is reserved for success
    match(left({ _tag: 'Right' }), { Right: () => 1 })
    // @ts-expect-error untagged errors require narrowing first
    match(untagged, { Right: () => 1 })
    return match(input, { ...cases, Rejected: () => 4 })
  }
  expect(typeChecks(right('ok'), right(1), right(1))).toBe(1)
})
