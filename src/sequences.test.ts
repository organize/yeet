import * as fc from 'fast-check'
import { expect, expectTypeOf, it } from 'vitest'

import { cleanupFailed } from './async.ts'
import {
  type AllFailed,
  type Check,
  type ChecksFailed,
  type Collected,
  type Either,
  type Left,
  type Rejected,
  all,
  suppressed,
  collect,
  firstOf,
  left,
  right,
  rejected,
  validate,
} from './index.ts'
import { checkProperty } from './property.test-helper.ts'

it('infers both branches across ordinary sources and keeps undefined as a win', () => {
  const rows = [
    left('miss'),
    right(undefined),
    left('offline'),
    right(42),
  ] as const
  type Errors = AllFailed<('miss' | 'offline' | Rejected)[]>
  type Search = Either<Errors, number | undefined>
  type Parts = Collected<(typeof rows)[number]>
  const set = new Set(rows)
  expectTypeOf(firstOf(rows)).toEqualTypeOf<Search>()
  type IteratorErrors = AllFailed<
    (
      | 'miss'
      | 'offline'
      | Rejected
      | import('./index.ts').CleanupFailed<Rejected>
    )[]
  >
  expectTypeOf(firstOf(set)).toEqualTypeOf<
    Either<
      | IteratorErrors
      | import('./index.ts').Suppressed<IteratorErrors, Rejected>,
      number | undefined
    >
  >()
  expectTypeOf(collect(set.values())).toEqualTypeOf<
    Collected<
      (typeof rows)[number] | Left<import('./index.ts').CleanupFailed<Rejected>>
    >
  >()
  expectTypeOf(collect(rows)).toEqualTypeOf<Parts>()
  expectTypeOf(firstOf([])).toEqualTypeOf<
    Either<AllFailed<Rejected[]>, never>
  >()
  expect(firstOf(set)).toEqual(right(undefined))
  expect(collect(set)).toEqual({
    failures: [left('miss'), left('offline')],
    values: [undefined, 42],
  })
  expect(firstOf([])).toEqual(left({ _tag: 'AllFailed', errors: [] }))
})

it('pulls a lazy lookup exactly through the winner and closes its source', () => {
  const events: string[] = []
  function* stores() {
    try {
      yield 'cache'
      yield 'archive'
      yield 'remote'
    } finally {
      events.push('close')
    }
  }
  const lookups = stores().map((name) => {
    events.push(name)
    return name === 'archive' ? right(7) : left('miss')
  })
  expect(firstOf(lookups)).toEqual(right(7))
  expect(events).toEqual(['cache', 'archive', 'close'])
  expect(collect(lookups)).toEqual({ values: [], failures: [] })
})

it('accepts a bare iterator without return and preserves its receiver', () => {
  const source = {
    [Symbol.iterator]() {
      return {
        count: 0,
        next() {
          return { done: false as const, value: right(++this.count) }
        },
      }
    },
  }
  expect(firstOf(source)).toEqual(right(1))
})

it('reads array positions directly and respects an explicit iterator factory', () => {
  const rows = [right(7), right(8)]
  Object.defineProperty(rows, Symbol.iterator, {
    value: function* () {
      using _lease = {
        [Symbol.dispose]() {
          throw 'close'
        },
      }
      yield right(9)
    },
  })
  expect(firstOf(rows)).toEqual(right(7))
  expect(collect(rows).values).toEqual([7, 8])
  expect(all([left('busy'), firstOf(() => rows)])).toEqual(
    left(suppressed('busy', [rejected('close')])),
  )
})

it('preserves defects accessing return and reading the close result', () => {
  for (const phase of ['return', 'done']) {
    const source = {
      [Symbol.iterator]() {
        return {
          next() {
            return { done: false as const, value: right(7) }
          },
          get return() {
            if (phase === 'return') throw phase
            return () => ({
              get done(): true {
                throw phase
              },
              value: undefined,
            })
          },
        }
      },
    }
    expect(all([left('busy'), firstOf(source)])).toEqual(
      left(suppressed('busy', [rejected(phase)])),
    )
  }
})

it('keeps earlier failures across suspended and throwing close', () => {
  const events: string[] = []
  function* search() {
    try {
      try {
        yield left('miss')
        yield right(1)
        events.push('unreachable')
      } finally {
        yield right(2)
        events.push('resumed')
      }
    } finally {
      events.push('closed')
      // oxlint-disable-next-line no-unsafe-finally -- exercise close failure
      throw 'jam'
    }
  }
  expect(firstOf(search())).toEqual(
    left({
      _tag: 'Suppressed',
      error: {
        _tag: 'AllFailed',
        errors: ['miss', cleanupFailed([rejected('jam')])],
      },
      suppressed: [{ cause: rejected('jam') }],
    }),
  )
  expect(events).toEqual(['closed'])
})

it('retains the prefix across failures opening or pulling a sequence', () => {
  const broken = {
    [Symbol.iterator](): never {
      throw 'open'
    },
  }
  expect(firstOf(broken)).toEqual(
    left({ _tag: 'AllFailed', errors: [rejected('open')] }),
  )
  expect(collect(broken)).toEqual({
    values: [],
    failures: [left(rejected('open'))],
  })
  function* rows() {
    yield left('a')
    yield right(42)
    throw 'pull'
  }
  expect(collect(rows())).toEqual({
    values: [42],
    failures: [left('a'), left(rejected('pull'))],
  })
  expect(collect(rows)).toEqual(collect(rows()))
})

it('records both an unreadable outcome and a broken disposer in order', () => {
  const unreadable = Object.defineProperty(right(1), 'value', {
    get() {
      throw 'read'
    },
  })
  function* rows() {
    using _lease = {
      [Symbol.dispose]() {
        throw 'close'
      },
    }
    yield left('earlier')
    yield unreadable
  }
  const errors = [
    'earlier',
    rejected('read'),
    cleanupFailed([rejected('close')]),
  ]
  expect(firstOf(rows())).toEqual(
    left({
      _tag: 'Suppressed',
      error: { _tag: 'AllFailed', errors },
      suppressed: [{ cause: rejected('close') }],
    }),
  )
  expect(collect(rows())).toEqual({ values: [], failures: errors.map(left) })
  const proxy = Proxy.revocable([right(1)], {})
  proxy.revoke()
  expect(collect(proxy.proxy)).toEqual({
    values: [],
    failures: [left(rejected(expect.any(TypeError)))],
  })
})

it('agrees across arrays, lazy iterators and extracted generators', async () => {
  await checkProperty(
    'outcome-sequences',
    fc.property(fc.array(fc.integer()), (xs) => {
      const outcomes = xs.map((n) => (n < 0 ? left(n) : right(n)))
      function* items() {
        yield* outcomes
      }
      const errors = xs.filter((n) => n < 0)
      const values = xs.filter((n) => n >= 0)
      const winner = values.length
        ? right(values[0])
        : left({ _tag: 'AllFailed', errors })
      for (const source of [outcomes, items, items(), outcomes.values()]) {
        expect(firstOf(source)).toEqual(winner)
      }
      for (const source of [outcomes, items, items(), outcomes.values()]) {
        expect(collect(source)).toEqual({ values, failures: errors.map(left) })
      }
    }),
  )
})

it('resumes dependent checks while retaining a structured success and independent failures', () => {
  function* authorize(
    check: Check,
    account: Either<'Missing', { limit: number }>,
    amount: number,
  ) {
    const budget = yield* check(account)
    if (budget && amount > budget.limit) yield* check(left('OverBudget'))
  }
  function submit(
    account: Either<'Missing', { limit: number }>,
    signed: boolean,
  ) {
    return validate(function* (check) {
      yield* authorize(check, account, 42)
      if (!signed) yield* check(left('Unsigned'))
      return { amount: 42, currency: 'EUR' as const }
    })
  }
  const missing = submit(left('Missing'), false)
  expectTypeOf(missing).toEqualTypeOf<
    Either<
      ChecksFailed<'Missing' | 'OverBudget' | 'Unsigned' | Rejected>,
      { amount: number; currency: 'EUR' }
    >
  >()
  expect(missing).toEqual(
    left({ _tag: 'ChecksFailed', errors: ['Missing', 'Unsigned'] }),
  )
  expect(submit(right({ limit: 10 }), false)).toEqual(
    left({ _tag: 'ChecksFailed', errors: ['OverBudget', 'Unsigned'] }),
  )
  expect(submit(right({ limit: 42 }), true)).toEqual(
    right({ amount: 42, currency: 'EUR' }),
  )
})
