import { expect, expectTypeOf, it } from 'vitest'

import {
  match,
  recover,
  right,
  left,
  rejected,
  type Either,
  type Exit,
  type FailureHandlers,
  suppressed,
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
  expectTypeOf(read).returns.toEqualTypeOf<string | 0 | null>()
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

it('preserves literal decisions through recovery and leaves mutable results alone', () => {
  function decide(input: Either<Missing | Denied, number>) {
    return match(recover(input, { Missing: () => right(0) }), {
      Right: (n) => (n ? 'print' : 'skip'),
      Denied: () => 'stop',
      Rejected: () => 'inspect',
    })
  }
  expectTypeOf(decide).returns.toEqualTypeOf<
    'print' | 'skip' | 'stop' | 'inspect'
  >()
  expect(decide(left({ _tag: 'Missing', id: 1 }))).toBe('skip')
  const box = match(right(1), { Right: (value) => ({ items: [value] }) })
  box.items.push(1)
  expect(box.items).toEqual([1, 1])
})

it('shares infrastructure handlers without hiding domain tags or release types', () => {
  const infrastructure = {
    Aborted: ({ reason }) => (reason === 'gone' ? 499 : 503),
    Rejected: ({ cause }) => String(cause),
    CleanupFailed: ({ failures }) => failures.length,
    Suppressed: ({ error }) => String(error),
  } satisfies FailureHandlers
  const domain = {
    Missing: ({ id }) => id,
    Denied: ({ reason }) => reason,
  } satisfies FailureHandlers<Missing | Denied, number | string>

  function render(input: Exit<Missing | Denied, string, 'Jam'>) {
    return match(input, {
      ...infrastructure,
      ...domain,
      Right: (value) => value.length,
      Suppressed: (e) => {
        expectTypeOf(e.suppressed[0].cause).toEqualTypeOf<'Jam' | Rejected>()
        return false
      },
    })
  }
  expectTypeOf(render).returns.toEqualTypeOf<number | string | false>()
  expect(render(left(suppressed({ _tag: 'Missing', id: 2 }, ['Jam'])))).toBe(
    false,
  )
  expect(render(left(rejected('oops')))).toBe('oops')
  expect(render(left({ _tag: 'Missing', id: 2 }))).toBe(2)
  function narrow(input: Either<Missing | Rejected, number>) {
    const { Rejected } = infrastructure
    return match(input, { Rejected, Missing: domain.Missing, Right: (n) => n })
  }
  expect(narrow(right(3))).toBe(3)
  function incomplete(input: Exit<Missing, string>) {
    // @ts-expect-error a shared group cannot swallow a new domain error
    match(input, { ...infrastructure, Right: () => 200 })
    // @ts-expect-error Denied is not an outcome of this operation
    match(input, { ...infrastructure, ...domain, Right: () => 200 })
  }
  incomplete(right('ok'))
})
