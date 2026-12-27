import { expect, expectTypeOf, it } from 'vitest'

import type { ScopedExit } from './protocol.ts'

import { cleanupFailed } from './async.ts'
import {
  acquire,
  spawn,
  aborted,
  left,
  recover,
  resource,
  right,
  scoped,
  suppressed,
  type AllFailed,
  type InferE,
  type Exit,
  type ScopeSignal,
  type Suppressed,
} from './index.ts'

const missing = { _tag: 'Missing' } as const
const denied = { _tag: 'Denied' } as const
const jam = { _tag: 'Jammed' } as const
type Mode = 'found' | 'missing' | 'denied' | 'jam' | 'both' | 'cancel'

function fixture(mode: Mode) {
  const parent = new AbortController()
  const events: string[] = []
  async function* read(s: ScopeSignal) {
    const lookup = s.fork(async function* () {
      yield* acquire(
        () => {
          events.push('open')
          return 'db'
        },
        {
          release: async () => {
            await Promise.resolve()
            events.push('close')
            return mode === 'jam' || mode === 'both'
              ? left(jam)
              : right(undefined)
          },
        },
      )
      if (mode === 'cancel') parent.abort('stop')
      if (mode === 'denied') return yield* left(denied)
      if (mode === 'missing' || mode === 'both') return yield* left(missing)
      return 'member'
    })
    return yield* recover(lookup.join(), {
      Missing: () => right('guest'),
    })
  }
  return { read, events, parent }
}

const routes = {
  direct: ({ parent, read }) => scoped(parent.signal, read),
  fork: ({ parent, read }) =>
    scoped(parent.signal, async function* (s) {
      return yield* s.fork(read)
    }),
  spawn: ({ parent, read }) =>
    scoped(parent.signal, async function* () {
      const job = yield* spawn(read)
      return yield* job.join()
    }),
  worker: ({ parent, read }) =>
    scoped(parent.signal, async function* (s) {
      for await (const job of s.forkEach([0], { concurrency: 1 }, (_, child) =>
        read(child),
      )) {
        return yield* job.result
      }
      parent.signal.throwIfAborted()
      throw new Error('Missing completion')
    }),
  group: ({ parent, read }) =>
    scoped(parent.signal, async function* (s) {
      const group = yield* s.forkAll({ account: read })
      return group.account
    }),
  race: ({ parent, read }) =>
    scoped(parent.signal, async function* (s) {
      return yield* s.forkRace([read])
    }),
  broadcast: ({ parent, read }) =>
    scoped(parent.signal, async function* (s) {
      const group = yield* s.broadcast(
        async function* () {
          yield 1
        },
        {
          account: (_, child) => read(child),
        },
        { maxLag: 1 },
      )
      return group.account
    }),
  resource: ({ parent, read }) =>
    scoped(parent.signal, async function* () {
      return yield* resource(read)
    }),
  nested: ({ parent, read }) =>
    scoped(parent.signal, async function* () {
      const description = resource(read).shared()
      const nested = resource(function* () {
        return yield* description
      })
      const { account } = yield* resource({ account: nested })
      return account
    }),
} satisfies Record<string, (f: ReturnType<typeof fixture>) => unknown>

type Results = {
  [K in keyof typeof routes]: Awaited<ReturnType<(typeof routes)[K]>>
}

it.each(['found', 'missing', 'denied', 'jam', 'both', 'cancel'] as const)(
  'preserves the helper through every owner (%s)',
  async (mode) => {
    const expected = {
      found: right('member'),
      missing: right('guest'),
      denied: left(denied),
      jam: left(cleanupFailed([jam])),
      both: left(suppressed(missing, [jam])),
      cancel: left(aborted('stop')),
    }[mode]
    for (const [name, run] of Object.entries(routes)) {
      const f = fixture(mode)
      const result = await run(f)
      expect(result, name).toEqual(expected)
      expect(f.events, name).toEqual(['open', 'close'])
    }
  },
)

it('uses Exit only when the primary can also escape directly', () => {
  type Busy = 'Busy'
  type Jam = 'Jam'
  type Report = Suppressed<Busy, Jam>
  type Normal = ScopedExit<Busy | Report, 1>
  expectTypeOf<Normal>().toEqualTypeOf<Exit<Busy, 1, Jam>>()
  type Recovered = InferE<ScopedExit<Report, 1>>
  expectTypeOf<Extract<Recovered, Busy | Jam>>().toBeNever()
  expectTypeOf<Report>().toExtend<Recovered>()
})

it('keeps the same direct, primary and secondary tags at each boundary', () => {
  expectTypeOf<Results>().toEqualTypeOf<
    Record<keyof Results, Results['direct']>
  >()
  type Failure = InferE<Results['direct']>
  type Combined = Extract<Failure, Suppressed>
  expectTypeOf<Extract<Failure, typeof missing | typeof jam>>().toBeNever()
  expectTypeOf<Extract<Failure, typeof denied>>().toEqualTypeOf<typeof denied>()
  expectTypeOf<Extract<Combined['error'], typeof missing>>().toEqualTypeOf<
    typeof missing
  >()
  expectTypeOf<
    Extract<Combined['suppressed'][number]['cause'], typeof jam>
  >().toEqualTypeOf<typeof jam>()
})

it('keeps a new release failure even when a child handled the same tag', async () => {
  const { read } = fixture('jam')
  const lease = resource(async function* (s) {
    const name = yield* read(s)
    return yield* acquire(() => name, { release: () => left(jam) })
  })
  const result = await scoped(async function* () {
    return yield* lease
  })
  expectTypeOf<Extract<InferE<typeof result>, typeof jam>>().toBeNever()
  expect(result).toEqual(left(cleanupFailed([jam])))
})

it('preserves recovered tags inside ordered failure reports', async () => {
  const { read } = fixture('denied')
  type Report = AllFailed<[InferE<Results['direct']>]>
  const group = await scoped(async function* (s) {
    return yield* s.forkFirst([read])
  })
  const chosen = await scoped(async function* () {
    return yield* resource.first([resource(read)])
  })
  expectTypeOf<
    Extract<InferE<typeof group>, AllFailed<readonly unknown[]>>
  >().toEqualTypeOf<Report>()
  expectTypeOf<
    Extract<InferE<typeof chosen>, AllFailed<readonly unknown[]>>
  >().toEqualTypeOf<Report>()
  for (const result of [group, chosen])
    expect(result).toEqual(left({ _tag: 'AllFailed', errors: [denied] }))
})
