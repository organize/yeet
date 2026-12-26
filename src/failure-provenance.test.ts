import { expect, expectTypeOf, it } from 'vitest'

import { cleanupFailed } from './async.ts'
import { createTrace } from './diagnostics.ts'
import {
  acquire,
  all,
  attempt,
  capture,
  collect,
  deadline,
  either,
  firstOf,
  isOutcome,
  left,
  match,
  recover,
  rejected,
  retry,
  right,
  scoped,
  suppressed,
  validate,
  type Either,
  type Exit,
  type InferE,
  type Rejected,
  type Suppressed,
  type ExitError,
  type AllFailed,
  type ChecksFailed,
} from './index.ts'
import { consume } from './stream.ts'

const busy = { _tag: 'Busy' } as const
const flush = { _tag: 'Flush' } as const
async function* sale() {
  yield* acquire(() => 1, { release: () => left(busy) })
  return 42
}

it('recognizes both sources of Busy without losing release provenance', async () => {
  function batch(value: unknown) {
    if (!isOutcome(value)) throw new TypeError('Expected a live outcome')
    expectTypeOf(value).toEqualTypeOf<Either<unknown, unknown>>()

    return all([left(flush), value])
  }

  const refusal = left(busy)
  const release = await scoped(sale)
  expect(release).toEqual(left(cleanupFailed([busy])))
  expect(batch(refusal)).toEqual(left(flush))
  expect(batch(release)).toEqual(left(suppressed(flush, [busy])))
})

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
      // @ts-expect-error A release-only tag is ineligible even if passed by untyped code.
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
            return yield* attempt(s.fork(sale).join())
          case 'capture':
            return yield* capture(s.fork(sale).join())
          case 'recover':
            return yield* recover(s.fork(sale).join(), {})
          case 'all':
            return yield* all([s.fork(sale).join()])
          case 'either':
            return yield* either(async function* () {
              return yield* s.fork(sale)
            })
          default:
            return yield* s.fork(sale)
        }
      },
    )
    expect(result, path).toEqual(left(cleanupFailed([busy])))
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
  // @ts-expect-error A release cannot be recovered as a domain refusal.
  expect(recover(released, { Busy: () => right(7) })).toBe(released)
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
    expect(result).toEqual(left(cleanupFailed([rejected(busy)])))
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
        yield* acquire(() => 2, { release: () => left(flush) })
        await new Promise<void>((resolve) =>
          child.addEventListener('abort', () => resolve(), { once: true }),
        )
        return 2
      },
    ])
  })
  expect(result).toEqual(left(cleanupFailed([rejected(busy), rejected(flush)])))
})

it('retains the first failed release when a parent adds another and a sibling wins', async () => {
  const result = await scoped(async function* (s) {
    return yield* s.forkFirst([
      async function* (child) {
        yield* acquire(() => 2, { release: () => left(flush) })
        return yield* child.fork(sale)
      },
      async () => {
        await new Promise<void>((resolve) => setImmediate(resolve))
        return right(7)
      },
    ])
  })
  expect(result).toEqual(left(cleanupFailed([rejected(busy), rejected(flush)])))
})

it('preserves release-only candidates in their ordered slots if no one wins', async () => {
  const result = await scoped(async function* (s) {
    return yield* s.forkFirst([sale, () => left('missing')])
  })
  expect(result).toEqual(
    left(
      suppressed(
        { _tag: 'AllFailed', errors: [cleanupFailed([busy]), 'missing'] },
        [rejected(busy)],
      ),
    ),
  )
})

it('transfers earlier cleanup exactly once when cancellation interrupts the search', async () => {
  const parent = new AbortController()
  const result = await scoped(parent.signal, async function* (s) {
    return yield* s.forkFirst([
      sale,
      async function* () {
        yield* acquire(() => 2, { release: () => left(flush) })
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
  expect(result.error.suppressed).toContainEqual({ cause: rejected(flush) })
  expect(result.error.suppressed).toContainEqual({ cause: rejected(busy) })
})

it('keeps a failed flush when selecting Busy under retry', async () => {
  for (const join of ['native', 'all', 'forkAll'] as const) {
    let writes = 0
    const result = await retry(
      { attempts: 2, on: ['Busy'] },
      async function* (s) {
        const written = Promise.withResolvers<void>()
        async function refuse() {
          await written.promise
          return left(busy)
        }
        async function* write() {
          yield* acquire(() => 1, { release: () => left(flush) })
          writes++
          written.resolve()
        }
        if (join === 'native') {
          const [check, receipt] = await Promise.all([
            refuse(),
            s.fork(write).join(),
          ])
          yield* check
          return yield* receipt
        }
        if (join === 'all') return yield* all([refuse(), s.fork(write).join()])
        return yield* s.forkAll([refuse, write])
      },
    )
    if (join === 'native') {
      expect(result).toEqual(left(busy))
      expect(writes).toBe(2)
    } else {
      expect(result).toEqual(
        left(suppressed(busy, [join === 'all' ? flush : rejected(flush)])),
      )
      expect(writes).toBe(1)
    }
  }
})

it('selects by position and retains only later cleanup, once per exit', async () => {
  const primary = left(busy)
  const failed = await scoped(sale)
  const other = await scoped(sale)
  const ordinary = left(busy)
  expect(all([primary, ordinary, left(rejected('body'))])).toBe(primary)
  expect(all([failed, failed])).toBe(failed)
  expect(all([primary, failed, failed, other])).toEqual(
    left(suppressed(busy, [busy, busy])),
  )
  const combined = all([failed, other])
  expect(all([primary, combined])).toEqual(left(suppressed(busy, [busy, busy])))
})

it('preserves existing suppression and cleanup from later failed bodies in key order', async () => {
  const cause = new Error('jam')
  const later = await scoped(async function* () {
    yield* acquire(() => 1, { release: () => left(flush) })
    return yield* left('missing')
  })
  const broken = await scoped(async function* () {
    yield* acquire(
      () => 1,
      () => {
        throw cause
      },
    )
  })
  const primary = left(suppressed(busy, [rejected('earlier')]))
  const result = await all({
    primary,
    later: () => Promise.resolve(later),
    [Symbol()]: broken,
  })
  expect(result).toEqual(
    left(suppressed(busy, [rejected('earlier'), flush, rejected(cause)])),
  )
})

it('retains the same release after narrowing and reports only real cleanup', async () => {
  const released = await scoped(sale)
  if (released._tag !== 'Left' || released.error._tag !== 'CleanupFailed')
    expect.fail('expected a failed close')
  const result = all([left(flush), left(released.error)])
  expectTypeOf<Extract<InferE<typeof result>, typeof busy>>().toBeNever()
  expect(result).toEqual(left(suppressed(flush, [busy])))
  expect(all([left(flush), left(busy)])).toEqual(left(flush))
})

it('keeps fresh refusals narrow through helpers and nested batches', async () => {
  const miss = left(busy)
  const direct = all([left(flush), miss])
  type Failure = typeof busy | typeof flush | Rejected
  expectTypeOf<InferE<typeof direct>>().toEqualTypeOf<Failure>()
  async function check() {
    return recover(capture(Promise.resolve(miss)), {})
  }
  const combined = await all({
    wire: left(flush),
    check,
    nested: () => direct,
    reader: either(async function* () {
      return yield* attempt(check)
    }),
  })
  expectTypeOf<InferE<typeof combined>>().toEqualTypeOf<Failure>()
  expect(combined).toEqual(left(flush))
  expect(Object.keys(miss)).toEqual(['_tag', 'error'])
})

it('preserves explicit releases across a typed identity and through the first batch slot', async () => {
  const job = await scoped(sale)
  const read = either(async function* () {
    return yield* attempt(() => recover(capture(job), {}))
  })
  const inner = await all([read, right(1)])
  const result = all([left(flush), inner])
  if (result._tag !== 'Left' || result.error._tag !== 'Suppressed')
    throw new Error('expected cleanup from the inner batch')
  expect(result.error).toEqual(suppressed(flush, [busy]))
  expectTypeOf<
    Extract<typeof result.error.error, typeof flush>
  >().toEqualTypeOf<typeof flush>()
})

it('retains explicit cleanup through widening and handles a broken tag', () => {
  const primary = left(flush)
  const explicit = left(suppressed(busy, [flush]))
  const result = all([primary, explicit])
  expect(result).toEqual(left(suppressed(flush, [flush])))
  const opaque: object = explicit.error
  const widened = all([primary, left(opaque)])
  expect(widened).toEqual(result)
  const broken = left({
    get _tag(): 'Busy' {
      throw new Error('tag')
    },
  })
  expect(all([primary, broken])).toBe(primary)
  const cause = new Error('unreadable cleanup')
  const damaged = left({
    _tag: 'Suppressed',
    error: busy,
    get suppressed(): readonly unknown[] {
      throw cause
    },
  })
  expect(all([primary, damaged])).toEqual(
    left(suppressed(flush, [rejected(cause)])),
  )
})

it('keeps a reader close defect visible through an Either helper', async () => {
  const cause = new Error('jam')
  async function* rows() {
    try {
      yield 1
    } finally {
      await Promise.reject(cause)
    }
  }
  function forward<E, A>(result: Either<E, A>) {
    return all([left(busy), result])
  }
  const drained = await consume(rows(), { each: () => left('stop') })
  const batch = forward(drained)
  expectTypeOf(drained).toMatchTypeOf<Either<InferE<typeof drained>, void>>()
  expect(batch).toEqual(left(suppressed(busy, [rejected(cause)])))
})

it('preserves ordinary and forwarded annotations through the same generic batch', () => {
  function pair<T extends Either<'Busy', number>>(second: T) {
    return all([left('Missing'), second])
  }
  function plain(second: Either<'Busy', number>) {
    return pair(second)
  }
  function forwarded(second: Either<'Busy', number>) {
    return pair(second)
  }
  type Failure = 'Missing' | 'Busy' | Rejected
  expectTypeOf(plain).returns.toEqualTypeOf<Either<Failure, [never, number]>>()
  expectTypeOf(forwarded).returns.toEqualTypeOf<
    Either<Failure, [never, number]>
  >()
  expect(forwarded(left('Busy'))).toEqual(plain(left('Busy')))
})

it('keeps a failed release through aggregation under retry', async () => {
  for (const path of [
    'direct',
    'fallback',
    'validate',
    'collect',
    'ordinary',
  ]) {
    let writes = 0
    const result = await retry(
      { attempts: 2, on: ['Busy'] },
      async function* (s) {
        const exit = await s
          .fork(async function* () {
            yield* acquire(() => 1, {
              release: () =>
                path === 'ordinary' ? right(undefined) : left(flush),
            })
            writes++
            if (path === 'ordinary') return yield* left(flush)
            return 42
          })
          .join()
        if (path === 'direct') return yield* all([left(busy), exit])
        if (path === 'collect') {
          const { failures } = collect([exit])
          return yield* all([left(busy), ...failures])
        }
        if (path === 'fallback')
          return yield* all([left(busy), firstOf([exit])])
        const checks = validate(function* (check) {
          yield* check(exit)
        })
        return yield* all([left(busy), checks])
      },
    )
    expect(writes, path).toBe(path === 'ordinary' ? 2 : 1)
    expect(result, path).toEqual(
      path === 'ordinary' ? left(busy) : left(suppressed(busy, [flush])),
    )
  }
})

it('closes at the first win and reports earlier cleanup instead of resuming the caller', async () => {
  const events: string[] = []
  const result = await scoped(async function* (s) {
    const exit = await s.fork(sale).join()
    const value = yield* firstOf(function* () {
      try {
        yield left('miss')
        yield exit
        yield right(7)
        events.push('extra lookup')
      } finally {
        events.push('closed')
      }
    })
    events.push('continued')
    return value
  })
  expect(events).toEqual(['closed'])
  expect(result).toEqual(left(cleanupFailed([busy])))
  expect(firstOf([left(busy), right(7)])).toEqual(right(7))
  expect(firstOf([left(rejected(busy)), right(7)])).toEqual(right(7))
})

it('keeps ordered errors and transfers each observed release once through nested searches', async () => {
  const released = await scoped(sale)
  const explicit = left(suppressed('miss', [flush]))
  const failed = firstOf([released, explicit, released])
  expect(failed).toEqual(
    left(
      suppressed(
        {
          _tag: 'AllFailed',
          errors: [
            cleanupFailed([busy]),
            explicit.error,
            cleanupFailed([busy]),
          ],
        },
        [busy, flush],
      ),
    ),
  )
  const found = firstOf([failed, right(7)])
  expect(found).toEqual(left(cleanupFailed([busy, flush])))
  expect(all([left('offline'), found])).toEqual(
    left(suppressed('offline', [busy, flush])),
  )
  expect(firstOf([explicit, right(7)])).toEqual(left(cleanupFailed([flush])))
  expect(firstOf([right(7), released])).toEqual(right(7))
})

it('retains a failed release even when closing the winning iterator throws', async () => {
  const exit = await scoped(sale)
  const cause = new Error('close')
  const failed = firstOf(function* () {
    try {
      yield exit
      yield right(7)
    } finally {
      // oxlint-disable-next-line no-unsafe-finally -- exercise close failure
      throw cause
    }
  })
  expect(failed).toEqual(
    left(
      suppressed(
        {
          _tag: 'AllFailed',
          errors: [cleanupFailed([busy]), cleanupFailed([rejected(cause)])],
        },
        [busy, rejected(cause)],
      ),
    ),
  )
  expect(all([left(flush), failed])).toEqual(
    left(suppressed(flush, [busy, rejected(cause)])),
  )
})

it('distinguishes plain and cleanup-bearing fallback inputs', () => {
  function search<T extends Either<'Busy', number>>(input: T) {
    return firstOf([input])
  }
  type Failed = AllFailed<('Busy' | Rejected)[]>
  expectTypeOf(search<Either<'Busy', number>>).returns.toEqualTypeOf<
    Either<Failed, number>
  >()
  const closing = firstOf([left(cleanupFailed([busy])), right(1)])
  expectTypeOf<
    Extract<InferE<typeof closing>, import('./index.ts').CleanupFailed>
  >().toEqualTypeOf<import('./index.ts').CleanupFailed<typeof busy>>()
})

it('resumes validation and retains cleanup once per exit even if a later check throws', async () => {
  const exit = await scoped(sale)
  const another = await scoped(sale)
  const explicit = left(suppressed('miss', [flush]))
  const cause = new Error('check')
  const resumed: unknown[] = []
  const checks = validate(function* (check) {
    resumed.push(yield* check(exit))
    resumed.push(yield* check(right(7)))
    yield* check(explicit)
    yield* check(exit)
    yield* check(another)
    throw cause
  })
  expect(resumed).toEqual([undefined, 7])
  expect(checks).toEqual(
    left(
      suppressed(
        {
          _tag: 'ChecksFailed',
          errors: [
            cleanupFailed([busy]),
            explicit.error,
            cleanupFailed([busy]),
            cleanupFailed([busy]),
            rejected(cause),
          ],
        },
        [busy, flush, busy],
      ),
    ),
  )
  expect(all([left('offline'), checks])).toEqual(
    left(suppressed('offline', [busy, flush, busy])),
  )
})

it('forwards release failures across validation and fallback in either order', async () => {
  const exit = await scoped(sale)
  const checked = validate(function* (check) {
    yield* check(firstOf([exit]))
  })
  expect(firstOf([checked, right(7)])).toEqual(left(cleanupFailed([busy])))
  expect(recover(checked, { ChecksFailed: () => right(7) })).toBe(checked)
})

it('keeps the validation payload type independent of release provenance', () => {
  function verify<T extends Either<'Busy', number>>(input: T) {
    return validate(function* (check) {
      yield* check(input)
      return 7
    })
  }
  type Failed = ChecksFailed<'Busy' | Rejected>
  // oxlint-disable-next-line require-yield -- no checks means no cleanup
  const empty = validate(function* () {
    return 7
  })
  expectTypeOf(empty).toEqualTypeOf<Either<ChecksFailed<Rejected>, number>>()
  expectTypeOf(verify<Either<'Busy', number>>).returns.toEqualTypeOf<
    Either<Failed, number>
  >()
  expectTypeOf(verify<Either<'Busy', number>>).returns.toEqualTypeOf<
    Either<Failed, number>
  >()
  const explicit = validate(function* (check) {
    yield* check(left(suppressed('miss', [flush])))
  })
  expectTypeOf<Extract<InferE<typeof explicit>, Suppressed>>().not.toBeNever()
  expect(firstOf([explicit, right(7)])).toEqual(left(cleanupFailed([flush])))
})

it('partitions like a loop that keeps each original failure for the caller', async () => {
  const exit = await scoped(sale)
  const refusal = left(busy)
  const inputs = [right(1), refusal, exit, right(2), exit]
  const failures = []
  const values = []
  for (const item of inputs) {
    if (item._tag === 'Left') failures.push(item)
    else values.push(item.value)
  }
  for (const parts of [
    collect(inputs),
    collect(inputs.values()),
    collect(function* () {
      yield* inputs
    }),
    await collect([
      right(1),
      refusal,
      Promise.resolve(exit),
      right(2),
      () => exit,
    ]),
  ]) {
    expect(parts.values).toEqual(values)
    expect(parts.failures).toHaveLength(failures.length)
    failures.forEach((failure, i) => expect(parts.failures[i]).toBe(failure))
    expect(parts.failures.map((f) => f.error)).toEqual([
      busy,
      cleanupFailed([busy]),
      cleanupFailed([busy]),
    ])
    expect(all([left(flush), ...parts.failures])).toEqual(
      left(suppressed(flush, [busy])),
    )
  }
})

it('leaves the choice to report, propagate or rebuild a joined failure with the caller', async () => {
  for (const action of ['report', 'forward', 'rebuild']) {
    let calls = 0
    const result = await retry(
      { attempts: 2, on: ['Busy'] },
      async function* (s) {
        if (++calls > 1) return yield* left(busy)
        const { failures } = await collect([s.fork(sale).join()])
        for (const failure of failures) {
          if (action === 'report') return failure.error
          if (action === 'rebuild') return yield* left(failure.error)
          return yield* failure
        }
        return 42
      },
    )
    expect(calls, action).toBe(1)
    expect(result, action).toEqual(
      action === 'report'
        ? right(cleanupFailed([busy]))
        : left(cleanupFailed([busy])),
    )
  }
})

it('partitions without reading the failure payload', () => {
  let reads = 0
  const refusal = Object.defineProperty(left(busy), 'error', {
    get() {
      reads++
      return busy
    },
  })
  expect(collect([refusal]).failures[0]).toBe(refusal)
  expect(collect(new Set([refusal])).failures[0]).toBe(refusal)
  expect(reads).toBe(0)
})

it('keeps ordinary partitions free of speculative cleanup', () => {
  function regroup<T extends Either<'Busy', number>>(input: T) {
    return all([left('Missing'), ...collect([input]).failures])
  }
  type Failure = 'Missing' | 'Busy' | Rejected
  expectTypeOf(regroup<Either<'Busy', number>>).returns.toEqualTypeOf<
    Either<Failure, [never, ...never[]]>
  >()
})

it('distinguishes a forced close from an identical pull defect under retry', async () => {
  for (const phase of ['close', 'pull', 'exhaust'] as const) {
    let writes = 0
    const events: string[] = []
    const result = await retry(
      { attempts: 2, on: ['Busy'] },
      async function* () {
        const receipt = firstOf(function* () {
          writes++
          if (phase === 'pull') throw flush
          using _press = {
            [Symbol.dispose]() {
              events.push('close')
              throw flush
            },
          }
          // On exhaustion, the very same disposer throws inside next().
          if (phase === 'exhaust') return
          yield right(7)
          events.push('resumed')
        })
        expect(receipt).toEqual(
          phase === 'close'
            ? left(
                suppressed(
                  {
                    _tag: 'AllFailed',
                    errors: [cleanupFailed([rejected(flush)])],
                  },
                  [rejected(flush)],
                ),
              )
            : left({ _tag: 'AllFailed', errors: [rejected(flush)] }),
        )
        return yield* all([left(busy), receipt])
      },
    )
    expect(writes, phase).toBe(phase === 'close' ? 1 : 2)
    expect(events, phase).toEqual(
      phase === 'pull' ? [] : Array(writes).fill('close'),
    )
    expect(result).toEqual(
      phase === 'close'
        ? left(suppressed(busy, [rejected(flush)]))
        : left(busy),
    )
  }
})

it('preserves a close defect after an unreadable item in both consumers', () => {
  const item = Object.defineProperty(right(1), 'value', {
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
    yield item
  }
  const parts = collect(rows)
  expect(parts.failures).toEqual([
    left(rejected('read')),
    left(cleanupFailed([rejected('close')])),
  ])
  const expected = left(suppressed(busy, [rejected('close')]))
  expect(all([left(busy), ...parts.failures])).toEqual(expected)
  expect(all([left(busy), firstOf(rows)])).toEqual(expected)
  expect(firstOf([...parts.failures, right(7)])).toEqual(
    left(cleanupFailed([rejected('close')])),
  )
})

it('retains a failed close after a suspended finalizer without taking its yield', () => {
  const events: string[] = []
  const result = firstOf(function* () {
    using _lease = {
      [Symbol.dispose]() {
        events.push('dispose')
        throw flush
      },
    }
    try {
      yield right(1)
    } finally {
      events.push('closing')
      yield left('ignored')
      events.push('resumed')
    }
  })
  expect(events).toEqual(['closing', 'dispose'])
  expect(result).toEqual(
    left(
      suppressed(
        { _tag: 'AllFailed', errors: [cleanupFailed([rejected(flush)])] },
        [rejected(flush)],
      ),
    ),
  )
  expect(all([left(busy), result])).toEqual(
    left(suppressed(busy, [rejected(flush)])),
  )
})
