import * as fc from 'fast-check'
import { expect, expectTypeOf, it } from 'vitest'
import { z } from 'zod'

import {
  fromJSON,
  isSerializedEither,
  type SerializedEither,
} from './either.ts'
import {
  aborted,
  attempt,
  left,
  rejected,
  right,
  scoped,
  suppressed,
  type Either,
  type Exit,
  type InferA,
  type Rejected,
} from './index.ts'
import { checkProperty } from './property.test-helper.ts'
import {
  eitherSchema,
  exitSchema,
  parse,
  serializedEitherSchema,
  serializedExitSchema,
} from './schema.ts'

it('infers release, cancellation and defect payloads in separate Exit slots', async () => {
  const schema = exitSchema({
    error: z.literal('Busy'),
    value: z.number(),
    release: z.literal('Jam'),
    reason: z.literal('Stop'),
    cause: z.literal('Crash'),
  })
  const parsed = await parse(schema, { _tag: 'Right', value: 42 })
  expectTypeOf<InferA<typeof parsed>>().toEqualTypeOf<
    Exit<'Busy', number, 'Jam', 'Stop', 'Crash'>
  >()
  expect(parsed).toEqual(right(right(42)))
})

function wire(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value))
}

it('restores a void scope result and infers omitted payloads', async () => {
  const posted = await scoped(async function* () {
    return yield* attempt(() => Promise.resolve())
  })
  const empty = { _tag: 'Right' } as const satisfies SerializedEither<
    never,
    void
  >
  expect(wire(posted)).toStrictEqual(empty)
  expectTypeOf(fromJSON(empty)).toEqualTypeOf<Either<Rejected, undefined>>()
  expectTypeOf(fromJSON({ _tag: 'Left' })).toEqualTypeOf<
    Either<undefined | Rejected, never>
  >()
  expectTypeOf(fromJSON(right(1).toJSON())).toEqualTypeOf<Either<Rejected, 1>>()
  expectTypeOf<typeof empty>().not.toMatchTypeOf<
    SerializedEither<never, number>
  >()
  expect(await parse(exitSchema({ value: z.void() }), empty)).toStrictEqual(
    right(posted),
  )
  expect(await parse(serializedExitSchema(), empty)).toStrictEqual(
    right({ _tag: 'Right', value: undefined }),
  )
})

it('round trips both branches and nested exit failures through JSON', async () => {
  await checkProperty(
    'wire-payload',
    fc.asyncProperty(
      fc.oneof(
        fc.constant(undefined),
        fc.constant(null),
        fc.integer(),
        fc.string(),
        fc.boolean(),
      ),
      async (payload) => {
        for (const result of [right(payload), left(payload)]) {
          const input = wire(result)
          if (!isSerializedEither(input))
            throw new Error('Rejected serialized outcome')
          expect(fromJSON(input)).toStrictEqual(result)
          expect(await parse(eitherSchema(), input)).toStrictEqual(
            right(result),
          )
          expect(await parse(serializedEitherSchema(), input)).toStrictEqual(
            right(result.toJSON()),
          )
        }
        for (const error of [
          aborted(payload),
          rejected(payload),
          suppressed(aborted(payload), [rejected(payload)]),
        ]) {
          const result = left(error)
          expect(await parse(exitSchema(), wire(result))).toStrictEqual(
            right(result),
          )
          expect(
            await parse(serializedExitSchema(), wire(result)),
          ).toStrictEqual(right(result.toJSON()))
        }
      },
    ),
  )
})

it('validates omitted payloads and still requires the envelope structure', async () => {
  const schema = eitherSchema({ value: z.string(), error: z.string() })
  for (const [tag, key] of [
    ['Right', 'value'],
    ['Left', 'error'],
  ] as const) {
    expect(await parse(schema, { _tag: tag })).toMatchObject({
      error: { issues: [{ path: [key] }] },
    })
    const extra = { _tag: tag, other: 1 }
    expect(isSerializedEither(extra)).toBe(false)
    expect(await parse(eitherSchema(), extra)).toMatchObject({ _tag: 'Left' })
  }
  expect(
    await parse(exitSchema(), {
      _tag: 'Left',
      error: { _tag: 'Suppressed', error: aborted('stop') },
    }),
  ).toMatchObject({ error: { issues: [{ path: ['error', 'suppressed'] }] } })
  expect(
    await parse(
      exitSchema({ cause: z.string() }),
      wire(left(rejected(undefined))),
    ),
  ).toMatchObject({ error: { issues: [{ path: ['error', 'cause'] }] } })
  expect(
    await parse(eitherSchema({ value: z.string().default('guest') }), {
      _tag: 'Right',
    }),
  ).toStrictEqual(right(right('guest')))
})

it('describes omitted wire fields without weakening required payloads', () => {
  const schema = serializedExitSchema()['~standard'].jsonSchema
  for (const direction of ['input', 'output'] as const) {
    expect(schema[direction]({ target: 'draft-07' })).toMatchObject({
      oneOf: [
        {
          required: ['_tag', 'error'],
          properties: {
            error: {
              anyOf: [
                { required: ['_tag'] },
                { required: ['_tag'] },
                { required: ['_tag', 'error', 'suppressed'] },
                { required: ['_tag', 'failures'] },
              ],
            },
          },
        },
        { required: ['_tag'] },
      ],
    })
  }
})
