import { expect, expectTypeOf, it } from 'vitest'

import { createTrace } from './diagnostics.ts'
import {
  aborted,
  attempt,
  capture,
  either,
  left,
  rejected,
  resource,
  right,
  scoped,
  suppressed,
  type Either,
  type Exit,
  type Rejected,
} from './index.ts'
import { assertTraceLifetimes } from './trace-invariants.test-helper.ts'

it('awaits one success payload on async delegation and preserves it on inspection', async () => {
  const pending = Promise.resolve(42 as const)
  const open = () => right(pending)
  const checked = capture(open)
  expect(checked._tag === 'Right' && checked.value).toBe(pending)
  const sync = either(function* () {
    return yield* open()
  })
  expectTypeOf(sync).toEqualTypeOf<Either<Rejected, Promise<42>>>()
  expect(sync._tag === 'Right' && sync.value).toBe(pending)
  const result = await either(async function* () {
    const direct = yield* open()
    const inspected = yield* checked
    const lazy = yield* attempt(open)
    const eager = yield* attempt(Promise.resolve(open()))
    const boxed = yield* attempt(() => right({ pending }))
    expect(boxed.pending).toBe(pending)
    return [direct, inspected, lazy, eager] as const
  })
  expectTypeOf(result).toEqualTypeOf<
    Either<Rejected, readonly [42, 42, 42, 42]>
  >()
  expect(result).toEqual(right([42, 42, 42, 42]))
})

it('delivers the resolved handle and releases the original payload through every composition', async () => {
  const pending = Promise.resolve(42 as const)
  const calls: Promise<42>[] = []
  const open = () => right(pending)
  const close = (raw: Promise<42>) => {
    calls.push(raw)
  }
  const db = resource(open, close)
  const nested = resource(function* () {
    const value = yield* db
    expectTypeOf(value).toEqualTypeOf<42>()
    return Promise.resolve(value)
  })
  const pair = resource(function* () {
    const value = yield* nested
    expectTypeOf(value).toEqualTypeOf<42>()
    return { value }
  })
  const result = await scoped(async function* (s) {
    const one = yield* s.acquire(open, close)
    const two = yield* s.acquire(db)
    const three = yield* s.acquire(pair)
    const [four, five] = yield* s.acquire(resource([db.shared(), db]))
    const six = yield* s.acquire(resource.first([db]))
    return [one, two, three.value, four, five, six] as const
  })
  if (result._tag === 'Left') throw result.error
  expectTypeOf(result.value).toEqualTypeOf<readonly [42, 42, 42, 42, 42, 42]>()
  expect(result.value).toEqual([42, 42, 42, 42, 42, 42])
  expect(calls).toHaveLength(6)
  for (const value of calls) expect(value).toBe(pending)
})

it.each(['direct', 'leaf', 'composed'] as const)(
  'joins a promised %s payload after cancellation and reports both defects',
  async (path) => {
    const controller = new AbortController()
    const trace = createTrace({ signal: controller.signal })
    const gate = Promise.withResolvers<number>()
    const events: string[] = []
    const flush = { _tag: 'Flush' } as const
    const open = () => {
      controller.abort('stop')
      return right(gate.promise)
    }
    const close = {
      release(raw: Promise<number>) {
        expect(raw).toBe(gate.promise)
        events.push('release')
        return left(flush)
      },
    }
    const leaf = resource(open, close)
    const job = scoped(trace.signal, async function* (s) {
      if (path === 'direct') yield* s.acquire(open, close)
      else
        yield* s.acquire(
          path === 'leaf'
            ? leaf
            : resource(function* () {
                return yield* leaf
              }),
        )
      events.push('used')
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(events).toEqual([])
    gate.reject('broken')
    const outcome = await job
    expectTypeOf(outcome).toEqualTypeOf<
      Exit<never, void, unknown, unknown, typeof flush>
    >()
    expect(outcome).toEqual(
      left(suppressed(aborted('stop'), [rejected('broken'), flush])),
    )
    expect(events).toEqual(['release'])
    assertTraceLifetimes(trace.snapshot())
  },
)

it('observes stateful thenables once per open and once per eager attempt', async () => {
  let reads = 0,
    calls = 0
  const payload = {
    // oxlint-disable-next-line unicorn/no-thenable
    get then() {
      reads++
      return function (this: unknown, resolve: (value: 42) => void) {
        expect(this).toBe(payload)
        calls++
        resolve(42)
      }
    },
  }
  const open = () => right(payload)
  const shared = attempt(Promise.resolve(open()))
  const outcome = await scoped(async function* (s) {
    const a = yield* shared
    const b = yield* shared
    const c = yield* s.acquire(open, (raw) => {
      expect(raw).toBe(payload)
    })
    const d = yield* s.acquire(
      resource(open, (raw) => {
        expect(raw).toBe(payload)
      }),
    )
    return [a, b, c, d] as const
  })
  expectTypeOf(outcome).toEqualTypeOf<Exit<never, readonly [42, 42, 42, 42]>>()
  expect(outcome).toEqual(right([42, 42, 42, 42]))
  expect([reads, calls]).toEqual([3, 3])
})

it('maps a rejected success payload once and keeps a nested Left as data', async () => {
  const mapped: unknown[] = []
  const job = attempt(
    Promise.resolve(right(Promise.reject<number>('offline'))),
    (cause) => {
      mapped.push(cause)
      return { _tag: 'Offline' }
    },
  )
  const run = async () =>
    either(async function* () {
      return yield* job
    })
  const outcome = await run()
  expectTypeOf(outcome).toEqualTypeOf<
    Either<Rejected | { readonly _tag: 'Offline' }, number>
  >()
  expect(outcome).toEqual(left({ _tag: 'Offline' }))
  expect(await run()).toBe(outcome)
  expect(mapped).toEqual(['offline'])
  const data = left('data')
  const saved = await either(async function* () {
    return { item: yield* attempt(() => right(Promise.resolve(data))) }
  })
  expect(saved).toEqual(right({ item: data }))
})

it('registers cleanup before a throwing payload getter and traces one open', async () => {
  const trace = createTrace()
  const events: string[] = []
  const raw = {
    // oxlint-disable-next-line unicorn/no-thenable
    get then(): never {
      events.push('then')
      throw 'bad'
    },
  }
  const result = await scoped(trace.signal, async function* (s) {
    yield* s.acquire(
      () => right(raw),
      (value) => {
        expect(value).toBe(raw)
        events.push('release')
      },
    )
    events.push('used')
  })
  expect(result).toEqual(left(rejected('bad')))
  expect(events).toEqual(['then', 'release'])
  assertTraceLifetimes(trace.snapshot())
})
