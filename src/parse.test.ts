import * as fc from 'fast-check'
import { expect, expectTypeOf, it } from 'vitest'
import { z } from 'zod'

import {
  either,
  left,
  recover,
  rejected,
  right,
  type Either,
  type Rejected,
} from './index.ts'
import { checkProperty } from './property.test-helper.ts'
import {
  eitherSchema,
  exitSchema,
  parse,
  type InvalidInput,
  type StandardSchemaV1,
} from './schema.ts'

it('infers the transformed output of a consumer schema from unknown input', async () => {
  const ticket = z.object({
    id: z.string(),
    cents: z.string().transform(Number).pipe(z.int().positive()),
  })
  const raw: unknown = { id: '17', cents: '1201' }
  const parsed = await parse(ticket, raw)
  expectTypeOf(parsed).toEqualTypeOf<
    Either<InvalidInput | Rejected, { id: string; cents: number }>
  >()
  expect(parsed).toEqual(right({ id: '17', cents: 1201 }))

  const result = await either(async function* () {
    const value = yield* await parse(ticket, { id: false, cents: '-1' })
    return value.cents
  })
  const recovered = recover(result, {
    InvalidInput: ({ issues }) => right(issues.map((issue) => issue.path)),
  })
  expect(recovered).toEqual(right([['id'], ['cents']]))
})

it('preserves a decoded failure as the successful result of parsing', async () => {
  const schema = eitherSchema({
    error: z.literal('SoldOut'),
    value: z.number(),
  })
  const parsed = await parse(schema, { _tag: 'Left', error: 'SoldOut' })
  expectTypeOf(parsed).toEqualTypeOf<
    Either<InvalidInput | Rejected, Either<'SoldOut', number>>
  >()
  expect(parsed).toEqual(right(left('SoldOut')))
})

it('calls an asynchronous validator once and preserves its original issues', async () => {
  let calls = 0
  const issues = [
    { message: 'bad', path: [{ key: 'row' }, 0, Symbol('field')], code: 123 },
  ]
  const schema = {
    '~standard': {
      version: 1,
      vendor: 'example',
      async validate() {
        calls++
        return { issues }
      },
    },
  } satisfies StandardSchemaV1
  const parsed = await parse(schema, null)
  expect(calls).toBe(1)
  expect(
    parsed._tag === 'Left' &&
      parsed.error._tag === 'InvalidInput' &&
      parsed.error.issues,
  ).toBe(issues)
})

it('captures synchronous defects, rejected validations and inaccessible metadata', async () => {
  const defect = new Error('schema offline')
  const sync = () => {
    throw defect
  }
  const asyncFailure = async () => {
    throw defect
  }

  for (const validate of [sync, asyncFailure]) {
    const result = await parse(
      { '~standard': { version: 1, vendor: 'example', validate } },
      {},
    )
    expect(result).toEqual(left(rejected(defect)))
  }
  const inaccessible = {
    get '~standard'(): never {
      throw defect
    },
  }
  expect(await parse(inaccessible, {})).toEqual(left(rejected(defect)))
})

it('prefixes both malformed and asynchronously invalid cleanup failures exactly once', async () => {
  const schema = exitSchema({
    cause: {
      '~standard': {
        vendor: 'example',
        version: 1,
        async validate() {
          return { issues: [{ message: 'bad receipt', path: ['id'] }] }
        },
      },
    },
  })
  const result = await parse(schema, {
    _tag: 'Left',
    error: {
      _tag: 'Suppressed',
      error: { _tag: 'Aborted', reason: 'recall' },
      suppressed: [null, { _tag: 'Rejected', cause: {} }],
    },
  })
  expect(result).toEqual(
    left({
      _tag: 'InvalidInput',
      issues: [
        { message: 'Expected Rejected', path: ['error', 'suppressed', 0] },
        {
          message: 'bad receipt',
          path: ['error', 'suppressed', 1, 'cause', 'id'],
        },
      ],
    }),
  )
})

it('matches the vendor across valid and invalid inputs, including undefined output', async () => {
  const schema = z
    .object({ cents: z.int().positive() })
    .transform(({ cents }) => (cents === 1 ? undefined : cents))
  await checkProperty(
    'parse-schema',
    fc.property(
      fc.oneof(
        fc.jsonValue(),
        fc.record({ cents: fc.oneof(fc.integer(), fc.constant(1)) }),
      ),
      async (input) => {
        const expected = await schema['~standard'].validate(input)
        const actual = await parse(schema, input)
        expect(actual).toEqual(
          expected.issues === undefined
            ? right(expected.value)
            : left({ _tag: 'InvalidInput', issues: expected.issues }),
        )
      },
    ),
  )
})

it('observes pending validations when a later cleanup validator throws', async () => {
  const pending = Promise.withResolvers<never>()
  const schema = exitSchema({
    cause: {
      '~standard': {
        version: 1,
        vendor: 'example',
        // oxlint-disable-next-line typescript/promise-function-async
        validate(value) {
          if (value === 'first') return pending.promise
          throw 'second'
        },
      },
    },
  })
  const parsed = await parse(schema, {
    _tag: 'Left',
    error: {
      _tag: 'Suppressed',
      error: { _tag: 'Aborted', reason: 'recall' },
      suppressed: [rejected('first'), rejected('second')],
    },
  })
  pending.reject('late failure')
  expect(parsed).toEqual(left(rejected('second')))
})

it('keeps synchronous checks awaitable and observes thenables once', async () => {
  const sync = parse(
    {
      '~standard': {
        version: 1,
        vendor: 'local',
        validate: () => ({ value: 42 }),
      },
    },
    null,
  )
  expect(sync).toBeInstanceOf(Promise)
  expect(await sync).toEqual(right(42))

  let reads = 0
  const pending = Promise.resolve({ value: 23 })
  const thenable = {
    // oxlint-disable-next-line unicorn/no-thenable
    get then() {
      reads++
      return pending.then.bind(pending)
    },
  }
  const parsed = await parse(
    {
      '~standard': {
        version: 1,
        vendor: 'foreign',
        // oxlint-disable-next-line typescript/promise-function-async
        validate: () => thenable as Promise<{ value: number }>,
      },
    },
    null,
  )
  expect(parsed).toEqual(right(23))
  expect(reads).toBe(1)
})

it('preserves a failed cleanup validation with an empty issue list', async () => {
  const schema = exitSchema({
    cause: {
      '~standard': {
        version: 1,
        vendor: 'local',
        validate: () => ({ issues: [] }),
      },
    },
  })
  const outcome = await parse(schema, {
    _tag: 'Left',
    error: {
      _tag: 'Suppressed',
      error: { _tag: 'Aborted', reason: 1 },
      suppressed: [rejected('offline')],
    },
  })
  expect(outcome).toEqual(left({ _tag: 'InvalidInput', issues: [] }))
})

it('shares a native promise across observation, repeated delegation and concurrent joins', async () => {
  let calls = 0
  const parsed = parse(
    {
      '~standard': {
        version: 1,
        vendor: 'test',
        async validate() {
          calls++
          return { value: 42 }
        },
      },
    },
    null,
  )
  expect(Promise.resolve(parsed)).toBe(parsed)
  expect(parsed.constructor).toBe(Promise)
  const read = async function* () {
    const a = yield* parsed
    const b = yield* parsed
    return a + b
  }
  const [observed, first, second] = await Promise.all([
    parsed,
    either(read),
    either(read),
  ])
  expectTypeOf(first).toEqualTypeOf<Either<InvalidInput | Rejected, number>>()
  expect(observed).toBe(await parsed)
  expect(first).toEqual(right(84))
  expect(second).toEqual(first)
  expect(calls).toBe(1)
})

it('preserves nested outcomes and shares the original Left with every cursor', async () => {
  const nested = parse(
    eitherSchema({ error: z.literal('Missing'), value: z.number() }),
    { _tag: 'Left', error: 'Missing' },
  )
  const result = await either(async function* () {
    return { saved: yield* nested }
  })
  expect(result).toEqual(right({ saved: left('Missing') }))
  const invalid = parse(z.number(), 'no')
  const fail = async function* () {
    return yield* invalid
  }
  expect(await either(fail)).toBe(await invalid)
  expect(await either(fail)).toBe(await invalid)
})

it('matches yield* await across success, failure and cancellation during unwind', async () => {
  for (const input of [42, null, 'reject', 'thenable']) {
    const schema: StandardSchemaV1<unknown, number | Promise<number>> = {
      '~standard': {
        version: 1,
        vendor: 'test',
        async validate(value) {
          if (value === 'reject') throw new Error('offline')
          if (value === 'thenable') return { value: Promise.resolve(42) }
          if (typeof value === 'number') return { value }
          return { issues: [{ message: 'no' }] }
        },
      },
    }
    async function run(direct: boolean, delay: number) {
      const controller = new AbortController()
      const events: string[] = []
      function cancel() {
        if (delay-- > 0) queueMicrotask(cancel)
        else controller.abort('stop')
      }
      queueMicrotask(cancel)
      const result = await either(async function* () {
        try {
          const job = parse(schema, input)
          const value = direct ? yield* job : yield* await job
          events.push(String(value), String(controller.signal.aborted))
          return value
        } finally {
          events.push('finally', String(controller.signal.aborted))
        }
      })
      return [result._tag, ...events, controller.signal.aborted]
    }
    for (let i = 0; i < 16; i++)
      expect(await run(true, i)).toEqual(await run(false, i))
  }
})
