import { expect, expectTypeOf, it } from 'vitest'
import { z } from 'zod'

import { type Rejected, type Aborted } from './async.ts'
import {
  type InferE,
  type Either,
  type SerializedEither,
  fromJSON,
  left,
  right,
} from './either.ts'
import {
  acquire,
  scoped,
  all,
  retry,
  cleanupFailed,
  suppressed,
  type CleanupFailed,
  type Suppressed,
} from './index.ts'
import { parse, exitSchema } from './schema.ts'
import { collectText, consume } from './stream.ts'

const busy = { _tag: 'Busy' } as const
const jam = { _tag: 'Jam' } as const
const policy = { attempts: 2, on: ['Busy'] } as const

function lease<const C>(cause: C) {
  return acquire(() => 7, { release: () => left(cause) })
}

async function* print() {
  return yield* lease(busy)
}

function forward<E, A>(result: Either<E, A>) {
  return result._tag === 'Left' ? left(result.error) : result
}

async function attempts<E>(input: Either<E, unknown>) {
  let count = 0
  // Include a real retryable body branch even for release-only inputs.
  const result = await retry(async function* () {
    if (++count > 1) return 'retried'
    return yield* all([input, left(busy)])
  }, policy)
  return { count, result }
}

const cause = z.object({ _tag: z.enum(['Busy', 'Jam']) })
const schema = exitSchema({
  error: z.object({ _tag: z.literal('Busy') }),
  release: cause,
})

it('preserves policy through extraction, reboxing, trusted JSON and schema decoding', async () => {
  const release = await scoped(print)
  const body = left(busy)
  const both = await scoped(async function* () {
    yield* lease(jam)
    return yield* body
  })
  expect(release).toEqual(
    left({ _tag: 'CleanupFailed', failures: [{ cause: busy }] }),
  )
  expect(both).toEqual(
    left({ _tag: 'Suppressed', error: busy, suppressed: [{ cause: jam }] }),
  )
  for (const [input, count] of [
    [body, 2],
    [release, 1],
    [both, 1],
    [all([body, release]), 1],
  ] as const) {
    const wire = JSON.parse(JSON.stringify(input)) as SerializedEither<
      unknown,
      unknown
    >
    const decoded = await parse(schema, wire)
    expect(decoded._tag).toBe('Right')
    if (decoded._tag === 'Left') continue
    for (const copy of [
      input,
      forward<unknown, unknown>(input),
      fromJSON(wire),
      decoded.value,
    ]) {
      const run = await attempts(copy)
      expect(run.count).toBe(count)
      expect(run.result).toEqual(count === 2 ? right('retried') : input)
    }
  }
})

it('keeps one occurrence through regrouping and two for distinct closes with the same cause', async () => {
  const x = await scoped(print)
  const y = await scoped(print)
  const refusal = left(busy)
  for (const result of [
    all([refusal, x, x]),
    all([all([refusal, x]), x]),
    all([refusal, all([x, x])]),
    all([refusal, x, forward(x)]),
  ])
    expect(result).toEqual(
      left({ _tag: 'Suppressed', error: busy, suppressed: [{ cause: busy }] }),
    )
  const two = all([refusal, x, y])
  expect(two).toEqual(
    left({
      _tag: 'Suppressed',
      error: busy,
      suppressed: [{ cause: busy }, { cause: busy }],
    }),
  )
  expect(all([all([refusal, x]), all([x, y])])).toEqual(two)
  expect(
    await scoped(async function* () {
      yield* lease(busy)
      return yield* x
    }),
  ).toEqual(all([x, y]))
})

it('selects by input order in both completion orders and stops a second print', async () => {
  for (const first of ['wire', 'press']) {
    let copies = 0
    const result = await retry(async function* () {
      const wire = Promise.withResolvers<ReturnType<typeof left<typeof busy>>>()
      const flush = Promise.withResolvers<void>()
      const press = scoped(async function* () {
        yield* acquire(() => 7, {
          async release() {
            await flush.promise
            return left(jam)
          },
        })
        return ++copies
      })
      const joined = all([wire.promise, press])
      if (first === 'wire') {
        wire.resolve(left(busy))
        await wire.promise
        flush.resolve()
      } else {
        flush.resolve()
        await press
        wire.resolve(left(busy))
      }
      return yield* joined
    }, policy)
    expect(copies).toBe(1)
    expect(result).toEqual(
      left({ _tag: 'Suppressed', error: busy, suppressed: [{ cause: jam }] }),
    )
  }
})

it('forwards an ordinary refusal by identity', () => {
  const refusal = left(busy)
  expect(all([refusal, left(jam)])).toBe(refusal)
  expect(forward(refusal)).toEqual(refusal)
  expect(all([right(1), right('ok')])).toEqual(right([1, 'ok']))
})

it('infers release-only tags through an extracted generator and tuple', async () => {
  const result = await scoped(print)
  type P = Aborted | Rejected
  type C = typeof busy | Rejected
  expectTypeOf(result).toEqualTypeOf<
    Either<P | CleanupFailed<C> | Suppressed<P, C>, 7>
  >()
  const pair = all([left(jam), result])
  expectTypeOf<InferE<typeof pair>>().toEqualTypeOf<
    P | typeof jam | CleanupFailed<C> | Suppressed<P | typeof jam, C>
  >()
  // @ts-expect-error Busy can only come from closing the press.
  const refused = await retry(print, policy)
  expect(refused).toEqual(result)
  const combined = await retry(
    async function* () {
      return yield* pair
    },
    // @ts-expect-error Aggregation cannot turn a release into a retryable refusal.
    policy,
  )
  expect(combined).toEqual(pair)
})

it('merges distinct closes in acquisition order and keeps a thrown release in the cleanup channel', async () => {
  const defect = new Error('paper cut')
  const result = await scoped(async function* () {
    yield* lease(busy)
    yield* lease(jam)
    yield* acquire(() => 1, {
      release: () => {
        throw defect
      },
    })
    return yield* left(busy)
  })
  expect(result).toEqual(
    left({
      _tag: 'Suppressed',
      error: busy,
      suppressed: [
        { cause: { _tag: 'Rejected', cause: defect } },
        { cause: busy },
        { cause: jam },
      ],
    }),
  )
})

it('preserves order and occurrence counts at every binary split of a batch', async () => {
  const a = await scoped(print)
  const b = await scoped(print)
  const options = [a, b, left(jam), right(1)]
  for (const first of options)
    for (const second of options)
      for (const third of options) {
        const flat = all([first, second, third])
        expect(all([first, all([second, third])])._tag).toBe(flat._tag)
        if (flat._tag === 'Right') continue // Successful tuples keep their grouping.
        expect(all([first, all([second, third])])).toEqual(flat)
        expect(all([all([first, second]), third])).toEqual(flat)
      }
})

it('does not promote a suppressed primary back into the retryable union', async () => {
  const report: Suppressed<typeof busy, typeof jam> = {
    _tag: 'Suppressed',
    error: busy,
    suppressed: [{ cause: jam }],
  }
  const combined = all([left(report), right(1)])
  const result = await retry(
    async function* () {
      return yield* combined
    },
    // @ts-expect-error Busy is present only inside a report.
    policy,
  )
  expect(result).toEqual(left(report))
})

it('accepts a known cause at either end and rejects possibly empty lists', () => {
  const prior: (typeof busy)[] = []
  const report = suppressed('write', [...prior, jam])
  expectTypeOf(report).toEqualTypeOf<
    Suppressed<'write', typeof busy | typeof jam>
  >()
  expect(report.suppressed).toEqual([{ cause: jam }])
  expectTypeOf(cleanupFailed([jam, ...prior])).toEqualTypeOf<
    CleanupFailed<typeof busy | typeof jam>
  >()

  expectTypeOf(prior).not.toMatchTypeOf<Parameters<typeof suppressed>[1]>()
  expectTypeOf<[]>().not.toMatchTypeOf<Parameters<typeof cleanupFailed>[0]>()
})

it('rejects empty incident lists at the untrusted boundary', async () => {
  const result = await parse(schema, {
    _tag: 'Left',
    error: { _tag: 'CleanupFailed', failures: [] },
  })
  expect(result._tag).toBe('Left')
})

it('keeps prior incidents when a stream also fails to close', async () => {
  const prior = await scoped(async function* () {
    yield* lease(jam)
    return yield* left(busy)
  })
  if (prior._tag === 'Right') return expect.unreachable()
  async function* rows<T>(row: T) {
    try {
      yield row
    } finally {
      // oxlint-disable-next-line no-unsafe-finally
      throw 'reader stuck'
    }
  }
  for (const result of [
    await consume(rows('row'), { each: () => prior }),
    await collectText(rows(prior)),
  ]) {
    expect(result).toEqual(
      left({
        _tag: 'Suppressed',
        error: busy,
        suppressed: [
          { cause: jam },
          { cause: { _tag: 'Rejected', cause: 'reader stuck' } },
        ],
      }),
    )
  }
})

it('combines heterogeneous release causes in a single nonempty report', () => {
  const result = all([left(cleanupFailed([busy])), left(cleanupFailed([jam]))])
  type Report = Extract<InferE<typeof result>, CleanupFailed>
  expectTypeOf<Report>().toEqualTypeOf<
    CleanupFailed<typeof busy | typeof jam>
  >()
  expect(result).toEqual(left(cleanupFailed([busy, jam])))
})
