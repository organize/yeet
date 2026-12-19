import { expect, expectTypeOf, it } from 'vitest'

import { createTrace } from './diagnostics.ts'
import {
  all,
  attempt,
  capture,
  deadline,
  either,
  firstOf,
  left,
  match,
  recover,
  rejected,
  retry,
  right,
  scoped,
  suppressed,
  validate,
  type ScopeSignal,
  type Exit,
  type ExitError,
  type AllFailed,
} from './index.ts'

const busy = { _tag: 'Busy' } as const
const flush = { _tag: 'Flush' } as const
async function* sale(s: ScopeSignal) {
  yield* s.acquire(() => 1, { release: () => left(busy) })
  return 42
}

it('keeps release provenance through identity-preserving operations and local joins', async () => {
  for (const path of [
    'fork',
    'forkAll',
    'forkRace',
    'scoped',
    'deadline',
    'attempt',
    'capture',
    'recover',
    'all',
    'either',
  ]) {
    let calls = 0
    const result = await retry(
      { attempts: 2, on: ['Busy'] },
      async function* (s) {
        calls++
        switch (path) {
          case 'forkAll':
            return yield* s.forkAll({ sale })
          case 'forkRace':
            return yield* s.forkRace([sale])
          case 'scoped':
            return yield* scoped(s, sale)
          case 'deadline':
            return yield* deadline({ signal: s, ms: 60000 }, sale)
          case 'attempt':
            return yield* attempt(s.fork(sale))
          case 'capture':
            return yield* capture(s.fork(sale))
          case 'recover':
            return yield* recover(s.fork(sale), {})
          case 'all':
            return yield* all([s.fork(sale)])
          case 'either':
            return yield* either(async function* () {
              return yield* s.fork(sale)
            })
          default:
            return yield* s.fork(sale)
        }
      },
    )
    expect(result, path).toEqual(left(busy))
    expect(calls, path).toBe(1)
  }
  // Recording a cleanup failure must never mark a shared domain error object.
  let attempts = 0
  const body = left(busy)
  expect(
    await retry({ attempts: 2, on: ['Busy'] }, async function* () {
      if (++attempts === 1) return yield* body
      return 42
    }),
  ).toEqual(right(42))
})

it('preserves aggregate order, permits explicit recovery and excludes infrastructure tags', async () => {
  const checks = validate(function* (check) {
    yield* check(left(busy))
    yield* check(left(flush))
  })
  const alternatives = firstOf(function* () {
    yield left(busy)
    yield left(flush)
  })
  expect(
    match(checks, { Right: () => [], ChecksFailed: (e) => e.errors }),
  ).toEqual([busy, flush])
  expect(recover(alternatives, { AllFailed: (e) => right(e.errors) })).toEqual(
    right([busy, flush]),
  )
  const released = await scoped(sale)
  expect(recover(released, { Busy: () => right(7) })).toEqual(right(7))
  const broken = left(suppressed(busy, [rejected('release')]))
  expect(recover(broken, {})).toBe(broken)
  let calls = 0
  const result = await retry(
    {
      attempts: 2,
      // @ts-expect-error a check may contain a defect
      on: ['ChecksFailed'],
    },
    async function* () {
      calls++
      return yield* checks
    },
  )
  expect(result).toBe(checks)
  expect(calls).toBe(1)
})

it.each([false, true])(
  'preserves early failed releases before a later forkFirst success (tracing %s)',
  async (tracing) => {
    const trace = createTrace()
    const result = await scoped(
      tracing ? trace.signal : new AbortController().signal,
      async function* (s) {
        return yield* s.forkFirst([
          sale,
          async () => {
            await new Promise<void>((resolve) => setImmediate(resolve))
            return right(7)
          },
        ])
      },
    )
    expectTypeOf(result).toEqualTypeOf<
      Exit<
        AllFailed<
          [ExitError<never, unknown, unknown, typeof busy>, ExitError<never>]
        >,
        number
      >
    >()
    expect(result).toEqual(left(rejected(busy)))
  },
)

it('keeps both releases when an early candidate fails and a losing sibling is cancelled', async () => {
  const result = await scoped(async function* (s) {
    return yield* s.forkFirst([
      sale,
      async () => {
        await new Promise<void>((resolve) => setImmediate(resolve))
        return right(7)
      },
      async function* (child) {
        yield* child.acquire(() => 2, { release: () => left(flush) })
        await new Promise<void>((resolve) =>
          child.addEventListener('abort', () => resolve(), { once: true }),
        )
        return 2
      },
    ])
  })
  expect(result).toEqual(left(suppressed(rejected(busy), [rejected(flush)])))
})

it('retains the first failed release when a parent adds another and a sibling wins', async () => {
  const result = await scoped(async function* (s) {
    return yield* s.forkFirst([
      async function* (child) {
        yield* child.acquire(() => 2, { release: () => left(flush) })
        return yield* child.fork(sale)
      },
      async () => {
        await new Promise<void>((resolve) => setImmediate(resolve))
        return right(7)
      },
    ])
  })
  expect(result).toEqual(left(suppressed(rejected(busy), [rejected(flush)])))
})

it('preserves release-only candidates in their ordered slots if no one wins', async () => {
  const result = await scoped(async function* (s) {
    return yield* s.forkFirst([sale, () => left('missing')])
  })
  expect(result).toEqual(left({ _tag: 'AllFailed', errors: [busy, 'missing'] }))
})

it('transfers earlier cleanup exactly once when cancellation interrupts the search', async () => {
  const parent = new AbortController()
  const result = await scoped(parent.signal, async function* (s) {
    return yield* s.forkFirst([
      sale,
      async function* (child) {
        yield* child.acquire(() => 2, { release: () => left(flush) })
        await new Promise<void>((resolve) => setImmediate(resolve))
        parent.abort('stop')
        return 2
      },
    ])
  })
  if (result._tag === 'Right' || result.error._tag !== 'Suppressed')
    throw new Error('missing cleanup')
  expect(result.error.error).toEqual({ _tag: 'Aborted', reason: 'stop' })
  expect(result.error.suppressed).toHaveLength(2)
  expect(result.error.suppressed).toContainEqual(rejected(flush))
  expect(result.error.suppressed).toContainEqual(rejected(busy))
})

it('distinguishes selecting one outcome from owning a group during retry', async () => {
  for (const join of ['all', 'forkAll'] as const) {
    let writes = 0
    const result = await retry(
      { attempts: 2, on: ['Busy'] },
      async function* (s) {
        const written = Promise.withResolvers<void>()
        async function refuse() {
          await written.promise
          return left(busy)
        }
        async function* write(child: ScopeSignal) {
          yield* child.acquire(() => 1, { release: () => left(flush) })
          writes++
          written.resolve()
        }
        if (join === 'all') return yield* all([refuse(), s.fork(write)])
        return yield* s.forkAll([refuse, write])
      },
    )
    if (join === 'all') {
      expect(result).toEqual(left(busy))
      expect(writes).toBe(2)
    } else {
      expect(result).toEqual(left(suppressed(busy, [rejected(flush)])))
      expect(writes).toBe(1)
    }
  }
})
