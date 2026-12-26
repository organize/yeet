import { expect, expectTypeOf, it } from 'vitest'
import { z } from 'zod'

import { cleanupFailed } from './async.ts'
import { createTrace } from './diagnostics.ts'
import {
  acquire,
  spawn,
  left,
  right,
  scoped,
  recover,
  rejected,
  deadline,
  retry,
  type Rejected,
  type Timeout,
  type Exit,
} from './index.ts'
import {
  exitErrorSchema,
  exitSchema,
  serializedExitSchema,
  parse,
} from './schema.ts'
import { assertTraceLifetimes } from './trace-invariants.test-helper.ts'

const flush = { _tag: 'FlushFailed', id: 7 } as const
const invalid = { _tag: 'InvalidData' } as const

it('infers a release error, preserves its payload and allows explicit recovery', async () => {
  const result = await scoped(async function* () {
    const id = yield* acquire(() => right(7), {
      release: async (value) => {
        expectTypeOf(value).toEqualTypeOf<number>()
        return left(flush)
      },
    })
    return id
  })
  expectTypeOf(result).toEqualTypeOf<
    Exit<never, number, unknown, unknown, typeof flush>
  >()
  expect(result).toEqual(left(cleanupFailed([flush])))
  if (result._tag !== 'Left' || result.error._tag !== 'CleanupFailed')
    expect.fail('expected cleanup')
  expect(result.error.failures[0].cause).toBe(flush)
  // @ts-expect-error Domain recovery cannot discharge a failed close.
  expect(recover(result, { FlushFailed: () => right(7) })).toBe(result)
})

it('keeps acquisition, body and release failures in the inferred union', async () => {
  const unavailable = { _tag: 'Unavailable' } as const
  const run = async (open: boolean) =>
    scoped(async function* () {
      yield* acquire(() => (open ? right(7) : left(unavailable)), {
        release: () => left(flush),
      })
      return yield* left(invalid)
    })
  const failed = await run(true)
  expectTypeOf(failed).toEqualTypeOf<
    Exit<
      typeof unavailable | typeof invalid,
      never,
      unknown,
      unknown,
      typeof flush
    >
  >()
  expect(failed).toEqual(
    left({
      _tag: 'Suppressed',
      error: invalid,
      suppressed: [{ cause: flush }],
    }),
  )
  expect(await run(false)).toEqual(left(unavailable))
  const schema = exitSchema({
    release: z.object({ _tag: z.literal('FlushFailed'), id: z.number() }),
    error: z.object({ _tag: z.literal('InvalidData') }),
  })
  expect(await parse(schema, JSON.parse(JSON.stringify(failed)))).toEqual(
    right(failed),
  )
})

it.each([false, true])(
  'joins typed and throwing releases in reverse order (traced: %s)',
  async (traced) => {
    const trace = createTrace()
    const effects: number[] = []
    const result = await scoped(
      traced ? trace.signal : new AbortController().signal,
      async function* () {
        yield* acquire(() => 1, {
          release: (n) => {
            effects.push(n)
            return left(flush)
          },
        })
        yield* acquire(
          () => 2,
          async (n) => {
            effects.push(n)
            throw 'broken'
          },
        )
        yield* acquire(() => 3, {
          release: async (n) => {
            effects.push(n)
            return left('rollback')
          },
        })
        yield* acquire(() => 4, {
          release: (n) => {
            effects.push(n)
            return right(undefined)
          },
        })
        return yield* left(invalid)
      },
    )
    expect(effects).toEqual([4, 3, 2, 1])
    expect(result).toEqual(
      left({
        _tag: 'Suppressed',
        error: invalid,
        suppressed: [
          { cause: rejected('broken') },
          { cause: flush },
          { cause: 'rollback' },
        ],
      }),
    )
    if (traced) {
      const snapshot = trace.snapshot()
      assertTraceLifetimes(snapshot)
      expect(
        snapshot.events
          .filter((e) => e.kind === 'release' && e.phase === 'failure')
          .map((e) => e.tag),
      ).toEqual([undefined, 'Rejected', 'FlushFailed'])
    }
  },
)

it('retains the domain failure under cancellation and refuses to recover over suppression', async () => {
  const parent = new AbortController()
  const outcome = await scoped(parent.signal, async function* () {
    yield* acquire(() => 7, { release: () => left(flush) })
    parent.abort('stop')
    return 42
  })
  expect(outcome).toEqual(
    left({
      _tag: 'Suppressed',
      error: { _tag: 'Aborted', reason: 'stop' },
      suppressed: [{ cause: flush }],
    }),
  )
  // @ts-expect-error A release-only tag has no domain handler.
  expect(recover(outcome, { FlushFailed: () => right(0) })).toBe(outcome)
})

it('preserves release failures from a cancelled unjoined child without widening the parent', async () => {
  const acquired = Promise.withResolvers<void>()
  const outcome = await scoped(async function* (owner) {
    void owner.fork(async function* (child) {
      yield* acquire(() => 7, { release: () => left(flush) })
      acquired.resolve()
      await new Promise<void>((resolve) =>
        child.addEventListener('abort', () => resolve(), { once: true }),
      )
      return 1
    })
    await acquired.promise
    return yield* right(2)
  })
  expectTypeOf(outcome).toEqualTypeOf<Exit<never, number>>()
  expect(outcome).toEqual(left(cleanupFailed([rejected(flush)])))
})

it('carries a joined release through a fork and completes successful releases', async () => {
  const result = await scoped(async function* (owner) {
    return yield* owner.fork(async function* () {
      yield* acquire(() => 1, { release: () => right(undefined) })
      return yield* acquire(() => right(7), {
        release: () => left(flush),
      })
    })
  })
  expectTypeOf(result).toEqualTypeOf<
    Exit<never, number, unknown, unknown, typeof flush>
  >()
  expect(result).toEqual(left(cleanupFailed([flush])))
})

it('reports multiple returned failures in acquisition order after a successful body', async () => {
  const result = await scoped(async function* () {
    yield* acquire(() => 1, { release: async () => left(flush) })
    yield* acquire(() => 2, { release: () => left('rollback') })
    return 3
  })
  expect(result).toEqual(left(cleanupFailed([flush, 'rollback'])))
})

it('points at the invalid release field when decoding a suppressed domain error', async () => {
  const schema = exitSchema({
    release: z.object({ _tag: z.literal('FlushFailed'), id: z.number() }),
  })
  const result = await parse(schema, {
    _tag: 'Left',
    error: {
      _tag: 'Suppressed',
      error: rejected('write'),
      suppressed: [{ cause: { _tag: 'FlushFailed', id: 'seven' } }],
    },
  })
  expect(result).toMatchObject({
    _tag: 'Left',
    error: {
      _tag: 'InvalidInput',
      issues: [{ path: ['error', 'suppressed', 0, 'cause', 'id'] }],
    },
  })
})

it('preserves a release that finishes after child cancellation wins the parent step exactly once', async () => {
  const parent = new AbortController()
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const result = scoped(parent.signal, async function* (owner) {
    return yield* owner.fork(async function* () {
      return yield* acquire(() => right(7), {
        release: async () => {
          started.resolve()
          await finish.promise
          return left(flush)
        },
      })
    })
  })
  await started.promise
  parent.abort('stop')
  finish.resolve()
  expect(await result).toEqual(
    left({
      _tag: 'Suppressed',
      error: { _tag: 'Aborted', reason: 'stop' },
      suppressed: [{ cause: rejected(flush) }],
    }),
  )
})

it('keeps domain errors out of void cleanup across groups and bounds', async () => {
  const outcome = await deadline({ ms: 5000 }, async function* (owner) {
    const [value] = yield* owner.forkAll([
      async function* () {
        yield* acquire(
          () => 1,
          () => {},
        )
        yield* acquire(
          () => 2,
          async () => {},
        )
        return yield* left(invalid)
      },
    ])
    return value
  })
  expectTypeOf(outcome).toEqualTypeOf<Exit<typeof invalid | Timeout, never>>()
  if (outcome._tag === 'Left' && outcome.error._tag === 'Suppressed') {
    expectTypeOf(outcome.error.suppressed).toEqualTypeOf<
      import('./async.ts').Incidents<Rejected>
    >()
  }
  expect(outcome).toEqual(left(invalid))
})

it('propagates only release errors into secondary positions through owned tasks', async () => {
  async function* task() {
    yield* acquire(() => 1, { release: () => left(flush) })
    return yield* left(invalid)
  }
  type Failed = Exit<typeof invalid, never, unknown, unknown, typeof flush>
  const grouped = await scoped(async function* (owner) {
    const [value] = yield* owner.forkAll([task])
    return value
  })
  expectTypeOf(grouped).toEqualTypeOf<Failed>()
  const spawned = await scoped(async function* () {
    const handle = yield* spawn(task)
    return yield* await handle.join()
  })
  expectTypeOf(spawned).toEqualTypeOf<Failed>()
  const bounded = await retry({ attempts: 1, on: ['InvalidData'] }, task)
  expectTypeOf(bounded).toEqualTypeOf<Failed>()
  const workers = await scoped(async function* (owner) {
    for await (const worker of owner.forkEach([1], { concurrency: 1 }, task)) {
      expectTypeOf(worker.result).toEqualTypeOf<Failed>()
      yield* worker.result
    }
    return 1
  })
  expectTypeOf(workers).toEqualTypeOf<
    Exit<typeof invalid, number, unknown, unknown, typeof flush>
  >()
  for (const outcome of [grouped, spawned, bounded, workers]) {
    expect(outcome).toEqual(
      left({
        _tag: 'Suppressed',
        error: invalid,
        suppressed: [{ cause: flush }],
      }),
    )
  }
})

it('requires explicit typed cleanup and validates it before opening', async () => {
  let opened = false
  const cause = new Error('bad release')
  const outcome = await scoped(async function* () {
    acquire(
      () => 7,
      // @ts-expect-error a plain release must not discard a returned Left
      () => left(flush),
    )
    // @ts-expect-error a typed release must return an outcome
    acquire(() => 7, { release: () => {} })
    return yield* acquire(
      () => {
        opened = true
        return 7
      },
      {
        get release(): never {
          throw cause
        },
      },
    )
  })
  expect(opened).toBe(false)
  expect(outcome).toEqual(left(rejected(cause)))
})

it('keeps domain-only decoding restricted to rejected secondary entries', async () => {
  const domain = z.object({ _tag: z.literal('InvalidData') })
  const schema = exitSchema({ error: domain })
  const decoded = await parse(schema, {
    _tag: 'Left',
    error: {
      _tag: 'Suppressed',
      error: invalid,
      suppressed: [{ cause: invalid }],
    },
  })
  expect(decoded).toMatchObject({
    _tag: 'Left',
    error: { _tag: 'InvalidInput' },
  })
  if (
    decoded._tag === 'Right' &&
    decoded.value._tag === 'Left' &&
    decoded.value.error._tag === 'Suppressed'
  ) {
    expectTypeOf(decoded.value.error.suppressed).toEqualTypeOf<
      import('./async.ts').Incidents<Rejected>
    >()
  }
})

it('decodes one release schema in every failure position and keeps domain errors out of cleanup', async () => {
  const options = {
    error: z.object({ _tag: z.literal('InvalidData') }),
    release: z.object({ _tag: z.literal('FlushFailed'), id: z.number() }),
  }
  const combined = {
    _tag: 'Suppressed',
    error: invalid,
    suppressed: [{ cause: flush }, { cause: rejected('late') }],
  } as const
  for (const error of [cleanupFailed([flush]), combined]) {
    const wire = left(error).toJSON()
    const result = await parse(exitSchema(options), wire)
    expect(result).toEqual(right(left(error)))
    expect(await parse(serializedExitSchema(options), wire)).toEqual(
      right(wire),
    )
    expect(await parse(exitErrorSchema(options), error)).toEqual(right(error))
    if (result._tag === 'Right')
      expectTypeOf(result.value).toEqualTypeOf<
        Exit<
          z.output<typeof options.error>,
          unknown,
          unknown,
          unknown,
          z.output<typeof options.release>
        >
      >()
  }
  const invalidList = { ...combined, suppressed: [{ cause: invalid }] }
  expect(await parse(exitErrorSchema(options), invalidList)).toMatchObject({
    error: {
      _tag: 'InvalidInput',
      issues: expect.arrayContaining([
        expect.objectContaining({ path: ['suppressed', 0, 'cause', '_tag'] }),
      ]),
    },
  })
})

it('routes async transforms by role and preserves both issue paths', async () => {
  let calls = 0
  const domain = z.object({ name: z.string() }).transform(async (x) => x.name)
  const id = z.object({ id: z.number() }).transform((x) => x.id)
  const release = {
    '~standard': {
      version: 1 as const,
      vendor: 'test',
      async validate(input: unknown) {
        calls++
        return id['~standard'].validate(input)
      },
    },
  }
  const schema = exitErrorSchema({ error: domain, release })
  expect(await parse(schema, { name: 'first', id: 1 })).toEqual(right('first'))
  expect(calls).toBe(0)
  expect((await parse(schema, { id: 7 }))._tag).toBe('Left')
  expect(calls).toBe(0)
  expect(await parse(schema, cleanupFailed([{ id: 7 }]))).toEqual(
    right(cleanupFailed([7])),
  )
  expect(calls).toBe(1)
  expect(
    await parse(schema, {
      _tag: 'Suppressed',
      error: {},
      suppressed: [{ cause: {} }],
    }),
  ).toMatchObject({
    error: {
      issues: [
        { path: ['error', 'name'] },
        { path: ['suppressed', 0, 'cause', 'id'] },
      ],
    },
  })
})
