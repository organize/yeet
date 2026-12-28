import { expect, expectTypeOf, it } from 'vitest'

import * as diagnostics from './diagnostics.ts'
import * as result from './either.ts'
import * as flow from './flow.ts'
import * as yeet from './index.ts'
import {
  acquire,
  spawn,
  type Either,
  type Exit,
  type ExitError,
  type AllFailed,
  type ScopeSignal,
  type ScopeTask,
  deadline,
  left,
  rejected,
  retry,
  right,
  scoped,
  suppressed,
} from './index.ts'
import * as schema from './schema.ts'
import * as stream from './stream.ts'
import * as testing from './testing.ts'

it('passes the actual child signal to every scoped body', async () => {
  const parent = new AbortController()
  const signals = new Set<ScopeSignal>()
  function observe(signal: ScopeSignal) {
    expect(signal).toBeInstanceOf(AbortSignal)
    expect(signal).not.toBe(parent.signal)
    signals.add(signal)
    return right(undefined)
  }

  const outcome = await scoped(parent.signal, async function* (outer) {
    yield* observe(outer)
    return yield* await deadline(
      { signal: outer, ms: 5000 },
      async function* (budget) {
        yield* observe(budget)
        return yield* await retry(
          async function* (attempt) {
            yield* observe(attempt)
            if (signals.size === 3) return yield* left({ _tag: 'Busy' })
            return 'ready' as const
          },
          { signal: budget, attempts: 2, on: ['Busy'] },
        )
      },
    )
  })

  expectTypeOf(outcome).toEqualTypeOf<
    Exit<{ readonly _tag: 'Busy' } | yeet.Timeout, 'ready'>
  >()
  expect(outcome).toEqual(right('ready'))
  expect(signals.size).toBe(4)
})

type Missing = { readonly _tag: 'Missing'; readonly id: number }
type Denied = { readonly _tag: 'Denied'; readonly permission: string }

it('keeps one exit envelope for mixed task forms and nested scopes', async () => {
  const load = async (child: ScopeSignal) =>
    scoped(child, async function* () {
      yield* right(1)
      if (child.aborted)
        return yield* left<Missing>({ _tag: 'Missing', id: 17 })
      return 'user' as const
    })
  const policy = async function* (child: ScopeSignal) {
    yield* yeet.ensure(!child.aborted, (): Denied => ({
      _tag: 'Denied',
      permission: 'read',
    }))
    return 42 as const
  }

  const outcome = await deadline({ ms: 5000 }, async function* (scope) {
    const single = await scope.fork(load).join()
    expectTypeOf(single).toEqualTypeOf<Exit<Missing, 'user'>>()
    const tasks = [load, policy, () => right(true as const)] as const
    const group = await scope.forkAll(tasks).join()
    expectTypeOf(group).toEqualTypeOf<
      Exit<Missing | Denied, ['user', 42, true]>
    >()
    const first = await scope.forkFirst(tasks).join()
    expectTypeOf(first).toEqualTypeOf<
      Exit<
        AllFailed<[ExitError<Missing>, ExitError<Denied>, ExitError<never>]>,
        'user' | 42 | true
      >
    >()
    return yield* group
  })

  expectTypeOf(outcome).toEqualTypeOf<
    Exit<Missing | Denied | yeet.Timeout, ['user', 42, true]>
  >()
  expect(outcome).toEqual(right(['user', 42, true]))
})

it('preserves the typed primary when a nested task fails during cleanup', async () => {
  const missing: Missing = { _tag: 'Missing', id: 17 }
  const task = async (child: ScopeSignal) =>
    scoped(child, async function* () {
      yield* acquire(
        () => 1,
        () => {
          throw 'close'
        },
      )
      return yield* left(missing)
    })
  const outcome = await scoped(async function* () {
    const child = yield* spawn(task)
    return yield* await child.join()
  })
  expectTypeOf(outcome).toEqualTypeOf<Exit<Missing, never>>()
  expect(outcome).toEqual(left(suppressed(missing, [rejected('close')])))
  if (outcome._tag === 'Left' && outcome.error._tag === 'Suppressed') {
    const primary = outcome.error.error
    if (primary._tag === 'Missing')
      expectTypeOf(primary.id).toEqualTypeOf<number>()
  }
})

it('preserves explicitly typed tasks and ordinary outcome values', async () => {
  const read: ScopeTask<Missing, number> = () => right(1)
  const nested: Either<Denied, string> = left({
    _tag: 'Denied',
    permission: 'read',
  })
  const result = await scoped(async function* (signal) {
    const items = await signal.forkAll([read, () => right(nested)]).join()
    expectTypeOf(items).toEqualTypeOf<Exit<Missing, [number, typeof nested]>>()
    return yield* items
  })
  expect(result).toEqual(right([1, nested]))
})

it('lets both children join but only forks delegate directly', async () => {
  const result = await scoped(async function* (signal) {
    const fork = signal.fork(() => right(1))
    const child = yield* spawn(() => right(1))
    type Job = yeet.Child<Exit<never, 1>>
    expectTypeOf(fork).toExtend<Job>()
    expectTypeOf(child).toEqualTypeOf<Job>()
    expectTypeOf(child).not.toExtend<yeet.Fork<Exit<never, 1>>>()
    return [yield* fork, yield* child.join()]
  })
  expect(result).toEqual(right([1, 1]))
})

it('keeps the runtime entry points focused and shares constructor identities', () => {
  const names = (entry: object) => Object.keys(entry).sort().join(' ')
  expect(names(yeet)).toBe(
    'aborted acquire all attempt capture cleanupFailed collect deadline either ensure firstOf forkEachStopped isEither left match recover rejected resource retry right scoped siblingSettled spawn suppressed validate',
  )
  expect(names(flow)).toBe(
    'attempt capture either ensure isEither left match recover right',
  )
  expect(names(result)).toBe(
    'Left Right eitherTag fromJSON isEither isLeft isRight isSerializedEither left right',
  )
  expect(names(schema)).toBe(
    'eitherSchema exitErrorSchema exitSchema parse serializedEitherSchema serializedExitSchema',
  )
  expect(names(diagnostics)).toBe(
    'createTrace explain formatTrace inspectFailure named',
  )
  expect(names(testing)).toBe(
    'checkSchedules compareSchedules formatFailure schedule',
  )
  expect(names(stream)).toBe(
    'bytes chunks collectText consume json lines ndjson sse text',
  )
  expect(yeet.left).toBe(result.left)
  expect(flow.right).toBe(result.right)
  expect(flow.isEither).toBe(result.isEither)
})

it('keeps detached signal methods bound to their original scope', async () => {
  const events: string[] = []
  const result = await scoped(async function* (owner) {
    // oxlint-disable-next-line typescript/unbound-method
    const { forkAll, select } = owner
    expect('acquire' in owner).toBe(false)
    expect('spawn' in owner).toBe(false)
    expect(Object.keys(owner)).toEqual([])
    // oxlint-disable-next-line typescript/unbound-method
    expect(forkAll).toBe(owner.forkAll)
    const resource = yield* acquire(
      async function (this: void, signal) {
        expect(this).toBeUndefined()
        expect(signal).toBe(owner)
        return right(20)
      },
      () => {
        events.push('released')
      },
    )
    const [n] = yield* forkAll([() => right(21)])
    for await (const [, value] of select({
      extra: async function* () {
        yield 1
      },
    })) {
      return resource + n + value
    }
    return 0
  })
  expect(result).toEqual(right(42))
  expect(events).toEqual(['released'])
})

it('preserves native abort propagation and isolates lazily bound operations', async () => {
  const parent = new AbortController()
  const reason = { closed: true }
  const signals: AbortSignal[] = []
  const outcome = await scoped(parent.signal, async function* (signal) {
    const request = new Request('https://example.invalid/', { signal })
    signals.push(signal, AbortSignal.any([signal]), request.signal)
    // Exercise detached methods with no receiver on both signals.
    /* oxlint-disable typescript/unbound-method */
    const fork = signal.fork
    const saved = await fork((child) => {
      expect(child.fork).not.toBe(fork)
      expect(child.fork).toBe(child.fork)
      return right(1)
    }).join()
    /* oxlint-enable typescript/unbound-method */
    yield* saved
    parent.abort(reason)
    return 2
  })
  expect(outcome).toEqual(left(yeet.aborted(reason)))
  expect(signals).toHaveLength(3)
  for (const signal of signals) {
    expect(signal.aborted).toBe(true)
    expect(signal.reason).toBe(reason)
  }
})

it('shares immutable cancellation reasons across scopes', () => {
  expect(Object.isFrozen(yeet.siblingSettled)).toBe(true)
  expect(Object.isFrozen(yeet.forkEachStopped)).toBe(true)
})
