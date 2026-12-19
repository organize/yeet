import { expect, expectTypeOf, it } from 'vitest'

import { createTrace, explain, named } from './diagnostics.ts'
import {
  type AllFailed,
  type Exit,
  type ExitError,
  type Either,
  type Resource,
  type ScopeSignal,
  either,
  retry,
  aborted,
  left,
  rejected,
  suppressed,
  resource,
  right,
  scoped,
} from './index.ts'
import { checkSchedules, schedule, type Controls } from './testing.ts'
import { assertTraceLifetimes } from './trace-invariants.test-helper.ts'

it('preserves empty tuples and reads dynamic choices at acquisition time', async () => {
  const empty = resource.first([])
  expectTypeOf(empty).toEqualTypeOf<Resource<AllFailed<[]>, never>>()
  const choices: Resource<string, number>[] = []
  const dynamic = resource.first(choices)
  expectTypeOf(dynamic).toEqualTypeOf<
    Resource<AllFailed<ExitError<string>[]>, number>
  >()
  const miss = await scoped(async function* (s) {
    return yield* s.acquire(empty)
  })
  expect(miss).toEqual(left({ _tag: 'AllFailed', errors: [] }))
  choices.push(
    resource(
      () => 42,
      () => {},
    ),
  )
  const hit = await scoped(async function* (s) {
    return yield* s.acquire(
      resource(function* () {
        return (yield* dynamic) + 1
      }),
    )
  })
  expect(hit).toEqual(right(43))
})

it('keeps only the winning dependency graph alive until its last user closes', async () => {
  const report = await checkSchedules(
    async ({ signal, gate }) => {
      const live = new Set<string>()
      const events: string[] = []
      function replica(name: string) {
        const db = resource(
          async () => {
            await gate(name)
            live.add(name)
            return name
          },
          (id) => {
            expect(live.delete(id)).toBe(true)
            events.push(`close ${id}`)
          },
        ).shared()
        return resource(function* () {
          const { a, b } = yield* resource({ a: db, b: db })
          expect(a).toBe(b)
          return a
        })
      }
      const result = await scoped(signal, async function* (s) {
        const id = yield* s.acquire(
          resource.first([replica('east'), replica('west')]),
        )
        expectTypeOf(id).toEqualTypeOf<string>()
        expect([...live]).toEqual([id])
        yield* s.acquire(
          () => id,
          (name) => {
            events.push(`release user ${name}`)
          },
        )
        return id
      })
      expect(live.size).toBe(0)
      if (result._tag === 'Left') throw new Error(JSON.stringify(result))
      const id = result.value
      expect(events).toEqual([
        `close ${id === 'east' ? 'west' : 'east'}`,
        `release user ${id}`,
        `close ${id}`,
      ])
    },
    () => right(undefined),
  )
  expect(report).toEqual(right({ runs: 2 }))
})

it('preserves ordered failures after partial acquisition', async () => {
  const closed: string[] = []
  function offline(name: string) {
    return resource(function* () {
      yield* resource(
        () => name,
        (id) => {
          closed.push(id)
        },
      )
      return yield* left(name)
    })
  }
  const result = await scoped(async function* (s) {
    return yield* s.acquire(resource.first([offline('a'), offline('b')]))
  })
  expect(result).toEqual(left({ _tag: 'AllFailed', errors: ['a', 'b'] }))
  expect(closed.sort()).toEqual(['a', 'b'])
})

it('joins late opens and keeps both release failures across cancellation', async () => {
  async function race({ signal, gate, abort }: Controls) {
    const closed: string[] = []
    const cancel = gate('cancel').then(() => abort('stop'))
    function replica(name: string) {
      return resource(
        async () => {
          await gate(`open ${name}`)
          return name
        },
        {
          release: async (id) => {
            await gate(`close ${id}`)
            closed.push(id)
            return left(id)
          },
        },
      )
    }
    const result = await scoped(signal, async function* (s) {
      yield* s.acquire(resource.first([replica('east'), replica('west')]))
      throw new Error('must not expose a handle after failed loser cleanup')
    })
    await cancel
    return { result, closed }
  }
  const report = await checkSchedules(
    race,
    async ({ result, closed }, { decisions }) => {
      const replay = await schedule(race, {
        replay: { decisions },
        trace: true,
      })
      if (replay._tag === 'Left') return replay
      expect(replay.value.outcome).toEqual({ result, closed })
      const snapshot = replay.value.snapshot!
      assertTraceLifetimes(snapshot)
      expect(explain(snapshot).roots[0]?.failedReleases).toHaveLength(2)
      expect(closed.toSorted()).toEqual(['east', 'west'])
      const path = decisions.map((d) => d.selected)
      const cancel = path.indexOf('cancel#1')
      const firstClose = path.findIndex((d) => d.startsWith('close '))
      // With no winner both losers are joined in input order. Otherwise
      // the loser's cleanup precedes disposal of the retained winner.
      const [a, b] = cancel === 0 ? ['east', 'west'] : closed
      const failures = suppressed(a, [b])
      expect(result).toEqual(
        left(
          cancel < firstClose ? suppressed(aborted('stop'), [a, b]) : failures,
        ),
      )
      return right(undefined)
    },
  )
  expect(report).toEqual(right({ runs: 14 }))
})

it('retains failed cleanup from an earlier rejected candidate and closes the winner', async () => {
  const events: string[] = []
  const east = resource(function* () {
    yield* resource(() => 'east', {
      release: (id) => {
        events.push(id)
        return left('flush')
      },
    })
    return yield* left('offline')
  })
  const run = await checkSchedules(
    async ({ signal, gate }) => {
      const west = resource(
        async () => {
          await gate('west')
          return 'west'
        },
        (id) => {
          events.push(id)
        },
      )
      return scoped(signal, async function* (s) {
        return yield* s.acquire(resource.first([east, west]))
      })
    },
    (result) => {
      expect(result).toEqual(left('flush'))
      return right(undefined)
    },
  )
  expect(run).toEqual(right({ runs: 1 }))
  expect(events).toEqual(['east', 'west'])
})

it('infers mixed values, per-slot errors and release failures independently', async () => {
  const offline = { _tag: 'Offline' } as const
  const refused = { _tag: 'Refused' } as const
  const flush = { _tag: 'Flush' } as const
  const release = { _tag: 'Release' } as const
  const east = resource((): Either<typeof offline, number> => left(offline), {
    release: () => left(flush),
  })
  const west = resource((): Either<typeof refused, string> => left(refused), {
    release: () => left(release),
  })
  const db = resource.first([east, west])
  type Miss = AllFailed<
    [
      ExitError<typeof offline, unknown, unknown, typeof flush>,
      ExitError<typeof refused, unknown, unknown, typeof release>,
    ]
  >
  type Cleanup = typeof flush | typeof release
  expectTypeOf(db).toEqualTypeOf<Resource<Miss, number | string, Cleanup>>()
  const result = await scoped(async function* (s) {
    return yield* s.acquire(db)
  })
  expectTypeOf(result).toEqualTypeOf<
    Exit<Miss, number | string, unknown, unknown, Cleanup>
  >()
  expect(result).toEqual(
    left({ _tag: 'AllFailed', errors: [offline, refused] }),
  )
  const plain = resource(
    () => 42 as const,
    () => {},
  )
  const value = await scoped(async function* (s) {
    return yield* s.acquire(resource.first([plain]))
  })
  expectTypeOf(value).toEqualTypeOf<Exit<AllFailed<[ExitError<never>]>, 42>>()
  expect(value).toEqual(right(42))
})

it('preserves release provenance and never retries a failed loser cleanup', async () => {
  const busy = { _tag: 'Busy' } as const
  let calls = 0
  const east = resource(
    () => 1,
    () => {},
  )
  const west = resource(() => 2, { release: () => left(busy) })
  const result = await retry(
    { attempts: 2, on: ['Busy'] },
    async function* (s) {
      calls++
      return yield* s.acquire(resource.first([east, west]))
    },
  )
  expect(calls).toBe(1)
  expect(result).toEqual(left(busy))
})

async function waitForAbort(s: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (s.aborted) resolve()
    else s.addEventListener('abort', () => resolve(), { once: true })
  })
}

async function connectionRace({ signal, gate }: Controls) {
  const order: string[] = []
  function open(id: string) {
    return resource(
      named(id, async (branch: ScopeSignal) =>
        either(async function* () {
          yield* branch.spawn(
            named(`monitor ${id}`, async function* (child: ScopeSignal) {
              yield* child.acquire(
                () => id,
                async () => {
                  await gate(`join ${id}`)
                  order.push(`join ${id}`)
                },
              )
              await waitForAbort(child)
            }),
          )

          await gate(`open ${id}`)
          return id
        }),
      ),
      (id) => {
        order.push(`release ${id}`)
      },
    )
  }
  const result = await scoped(signal, async function* (parent) {
    const id = yield* parent.acquire(
      resource.first([open('east'), open('west')]),
    )
    order.push(`use ${id}`)
    yield* parent.acquire(
      () => id,
      () => {
        order.push('release user')
      },
    )
    return id
  })
  return { result, order }
}

it('joins losing monitors before use and winning monitors after the last user', async () => {
  const paths = await checkSchedules(
    connectionRace,
    async ({ result, order }, replay) => {
      if (result._tag === 'Left') return result
      const winner = result.value
      const loser = winner === 'east' ? 'west' : 'east'
      expect(order).toEqual([
        `join ${loser}`,
        `release ${loser}`,
        `use ${winner}`,
        'release user',
        `join ${winner}`,
        `release ${winner}`,
      ])
      const run = await schedule(connectionRace, { replay, trace: true })
      if (run._tag === 'Left') return run
      expect(run.value.outcome).toEqual({ result, order })
      const snapshot = run.value.snapshot!
      assertTraceLifetimes(snapshot)
      const selected = snapshot.events.find(
        (e) => e.kind === 'resource.first' && e.phase === 'success',
      )!
      expect(selected.index).toBe(winner === 'east' ? 0 : 1)
      const cancelled = snapshot.events.find(
        (e) => e.phase === 'cancel' && e.cause === selected.id,
      )
      expect(cancelled).toMatchObject({
        kind: 'resource.candidate',
        index: loser === 'east' ? 0 : 1,
      })
      expect(explain(snapshot).roots[0]?.releases).toHaveLength(5)
      return right(undefined)
    },
  )
  expect(paths).toEqual(right({ runs: 4 }))
})

it('propagates a retained monitor failure through nested winners with its original cause', async () => {
  const trace = createTrace()
  const lost = { _tag: 'LostLease' } as const
  const trigger = Promise.withResolvers<void>()
  const connection = resource(
    async (branch) =>
      either(async function* () {
        yield* branch.spawn(
          named('heartbeat', async () => {
            await trigger.promise
            return left(lost)
          }),
        )

        return 17
      }),
    () => {},
  )
  const result = await scoped(trace.signal, async function* (s) {
    const value = yield* s.acquire(
      resource.first([resource.first([connection])]),
    )
    trigger.resolve()
    await waitForAbort(s)
    return value
  })
  expect(result).toEqual(left(rejected(lost)))
  const snapshot = trace.snapshot()
  assertTraceLifetimes(snapshot)
  expect(explain(snapshot).roots[0]?.origin).toMatchObject({
    kind: 'spawn',
    label: 'heartbeat',
    tag: 'LostLease',
  })
})

it.each([true, false])(
  'links a release failure to its actual disposer (winner=%s)',
  async (winner) => {
    const trace = createTrace()
    const flush = { _tag: 'Flush' } as const
    const faulty = resource(() => 1, {
      release: named('flush connection', () => left(flush)),
    })
    const normal = resource(
      () => 2,
      () => {},
    )
    const result = await scoped(trace.signal, async function* (s) {
      return yield* s.acquire(
        resource.first(winner ? [faulty, normal] : [normal, faulty]),
      )
    })
    expect(result).toEqual(left(flush))
    const snapshot = trace.snapshot()
    assertTraceLifetimes(snapshot)
    const root = explain(snapshot).roots[0]!
    expect(root.failedReleases).toHaveLength(1)
    expect(root.origin).toMatchObject({
      kind: 'release',
      label: 'flush connection',
      tag: 'Flush',
    })
  },
)

it('shows a live winner while loser cleanup blocks delivery', async () => {
  const trace = createTrace()
  const closing = Promise.withResolvers<void>()
  const unlock = Promise.withResolvers<void>()
  const pick = resource.first([
    resource(
      () => 1,
      () => {},
    ),
    resource(
      () => 2,
      named('close west', async () => {
        closing.resolve()
        await unlock.promise
      }),
    ),
  ])
  let used = false
  const output = scoped(trace.signal, async function* (s) {
    const value = yield* s.acquire(pick)
    used = true
    return value
  })
  await closing.promise
  try {
    expect(used).toBe(false)
    expect(trace.pending()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'resource.candidate',
          index: 0,
          state: 'running',
        }),
        expect.objectContaining({
          kind: 'resource.candidate',
          index: 1,
          state: 'closing',
        }),
        expect.objectContaining({ label: 'close west', kind: 'release' }),
      ]),
    )
  } finally {
    unlock.resolve()
  }
  expect(await output).toEqual(right(1))
  assertTraceLifetimes(trace.snapshot())
})

it('never delivers a winner whose monitor dies during loser cleanup', async () => {
  const dead = { _tag: 'Expired' } as const
  const trigger = Promise.withResolvers<void>()
  const winner = resource(
    async (s) =>
      either(async function* () {
        yield* s.spawn(async () => {
          await trigger.promise
          return left(dead)
        })

        return 42
      }),
    () => {},
  )
  const used: number[] = []
  const result = await scoped(async function* (parent) {
    const loser = resource(
      async (s) => {
        await waitForAbort(s)
        return 2
      },
      async () => {
        trigger.resolve()
        await waitForAbort(parent)
      },
    )
    used.push(yield* parent.acquire(resource.first([winner, loser])))
  })
  expect(result).toEqual(left(rejected(dead)))
  expect(used).toEqual([])
})

it('reports child failure during parent disposal once and keeps the original body failure', async () => {
  const lost = { _tag: 'Lost' } as const
  const trigger = Promise.withResolvers<void>()
  const result = await scoped(async function* (parent) {
    const leaf = resource(
      async (s) =>
        either(async function* () {
          yield* s.spawn(async () => {
            await trigger.promise
            return left(lost)
          })

          return s
        }),
      () => {},
    )
    const branch = yield* parent.acquire(resource.first([leaf]))
    yield* parent.acquire(
      () => 1,
      async () => {
        trigger.resolve()
        await waitForAbort(branch)
      },
    )
    return yield* left('primary')
  })
  expect(result).toEqual(left(suppressed('primary', [rejected(lost)])))
})

it('retains the inner failure when a healthy outer candidate arrives later', async () => {
  const flush = { _tag: 'FailedRollback' } as const
  const partial = resource(function* () {
    yield* resource(() => 1, { release: () => left(flush) })
    return yield* left('unavailable')
  })
  const run = await schedule(
    async ({ signal, gate }) =>
      scoped(signal, async function* (s) {
        const healthy = resource(
          async () => {
            await gate('healthy')
            return 2
          },
          () => {},
        )
        return yield* s.acquire(
          resource.first([resource.first([partial]), healthy]),
        )
      }),
    { trace: true },
  )
  if (run._tag === 'Left') throw new Error(JSON.stringify(run.error))
  expect(run.value.outcome).toEqual(left(flush))
  assertTraceLifetimes(run.value.snapshot!)
  expect(explain(run.value.snapshot!).roots[0]?.origin).toMatchObject({
    kind: 'release',
    tag: 'FailedRollback',
  })
})

it('rejects cycles across private caches but allows independent uses of the same search', async () => {
  const entries: Resource<unknown, unknown, unknown>[] = []
  const cyclic = resource.first(entries).shared()
  entries.push(cyclic)
  const failure = await scoped(async function* (s) {
    return yield* s.acquire(cyclic)
  })
  expect(failure).toMatchObject({
    error: {
      _tag: 'AllFailed',
      errors: [{ _tag: 'Rejected', cause: expect.any(TypeError) }],
    },
  })
  let opened = 0
  const pick = resource.first([
    resource(
      () => ++opened,
      () => {},
    ),
  ])
  expect(
    await scoped(async function* (s) {
      return yield* s.acquire(resource([pick, pick]))
    }),
  ).toEqual(right([1, 2]))
})

it('keeps teardown joined if a manual acquisition outlives its caller', async () => {
  const events: string[] = []
  const run = await schedule(
    async ({ signal, gate }) =>
      scoped(signal, async function* (s) {
        const db = resource(
          async () => {
            await gate('open')
            return 1
          },
          {
            release: async () => {
              await gate('dispose')
              events.push('closed')
              return left('late')
            },
          },
        )
        void s
          .acquire(resource.first([db]))
          [Symbol.asyncIterator]()
          .next()
        return yield* right('done')
      }),
    { trace: true },
  )
  if (run._tag === 'Left') throw new Error(JSON.stringify(run.error))
  expect(events).toEqual(['closed'])
  expect(run.value.outcome).toEqual(left(rejected('late')))
  assertTraceLifetimes(run.value.snapshot!)
})

it('isolates speculative caches but shares one completed selection between parent consumers', async () => {
  let opened = 0
  const released: number[] = []
  const db = resource(
    () => ++opened,
    (id) => {
      released.push(id)
    },
  ).shared()
  const pick = resource.first([db, db]).shared()
  const result = await scoped(async function* (s) {
    const pair = yield* s.acquire(resource({ left: pick, right: pick }))
    expect(released).toEqual([2])
    return pair
  })
  expect(result).toEqual(right({ left: 1, right: 1 }))
  expect(opened).toBe(2)
  expect(released).toEqual([2, 1])
})

it('rejects a failed monitor locally while another connection can still win', async () => {
  const failure = { _tag: 'Lost' } as const
  const run = await schedule(
    async ({ signal, gate }) =>
      scoped(signal, async function* (s) {
        const east = resource(
          async (branch) =>
            either(async function* () {
              yield* branch.spawn(() => left(failure))
              await waitForAbort(branch)
              return 'east'
            }),
          () => {},
        )
        const west = resource(
          async () => {
            await gate('west')
            return 'west'
          },
          () => {},
        )
        return yield* s.acquire(resource.first([east, west]))
      }),
    { trace: true },
  )
  if (run._tag === 'Left') throw new Error(JSON.stringify(run.error))
  expect(run.value.outcome).toEqual(right('west'))
  assertTraceLifetimes(run.value.snapshot!)
})

it('keeps monitor cleanup defects separate from declared resource releases', async () => {
  const flush = { _tag: 'Flush' } as const
  const lost = { _tag: 'MonitorClose' } as const
  const lease = resource(
    async (s) => {
      await s
        .spawn(async function* (child) {
          yield* child.acquire(() => 1, { release: () => left(lost) })
          await waitForAbort(child)
        })
        [Symbol.asyncIterator]()
        .next()
      return 17
    },
    { release: () => left(flush) },
  )
  const result = await scoped(async function* (s) {
    yield* s.acquire(resource.first([lease]))
    return yield* left('primary')
  })
  expectTypeOf(result).toEqualTypeOf<
    Exit<
      'primary' | AllFailed<[ExitError<never, unknown, unknown, typeof flush>]>,
      never,
      unknown,
      unknown,
      typeof flush
    >
  >()
  expect(result).toEqual(left(suppressed('primary', [rejected(lost), flush])))
})

it('keeps failure slots local through nested selection, sharing and named composition', async () => {
  const unavailable = { _tag: 'Unavailable' } as const
  const jam = { _tag: 'Jam' } as const
  const east = resource(
    (): Either<typeof unavailable, number> => left(unavailable),
    {
      release: () => left(jam),
    },
  )
  const west = resource(
    () => 'west' as const,
    () => {},
  )
  const local = resource.first([east, west]).shared()
  const route = resource
    .first([
      local,
      resource(
        () => false as const,
        () => {},
      ),
    ])
    .shared()
  const workflow = resource(function* () {
    return yield* resource({ send: route, confirm: route })
  })
  type Local = AllFailed<
    [ExitError<typeof unavailable, unknown, unknown, typeof jam>, ExitError]
  >
  type Miss = AllFailed<
    [ExitError<Local, unknown, unknown, typeof jam>, ExitError]
  >
  type Site = number | 'west' | false
  expectTypeOf(workflow).toEqualTypeOf<
    Resource<Miss, { send: Site; confirm: Site }, typeof jam>
  >()
  const outcome = await scoped(async function* (s) {
    return yield* s.acquire(workflow)
  })
  expectTypeOf(outcome).toEqualTypeOf<
    Exit<Miss, { send: Site; confirm: Site }, unknown, unknown, typeof jam>
  >()
  expect(outcome).toEqual(right({ send: false, confirm: false }))
})
