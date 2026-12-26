import * as fc from 'fast-check'
import { expect, expectTypeOf, it } from 'vitest'

import {
  fromJSON,
  isLeft,
  isRight,
  isSerializedEither,
  outcomeTag,
} from './either.ts'
import {
  acquire,
  all,
  attempt,
  capture,
  collect,
  either,
  firstOf,
  left,
  rejected,
  retry,
  right,
  scoped,
  suppressed,
  validate,
  type Either,
  type Outcome,
  type Rejected,
  type ScopeTask,
} from './index.ts'
import { checkProperty } from './property.test-helper.ts'
import { parse, eitherSchema } from './schema.ts'
import { bytes, chunks, collectText, consume, ndjson } from './stream.ts'

function unreadable<T extends object>(
  target: T,
  key: PropertyKey,
  cause: unknown,
): T {
  return new Proxy(target, {
    get(object, property, receiver) {
      if (property === key) throw cause
      return Reflect.get(object, property, receiver)
    },
  })
}

it('infers only candidates, including conditional exhaustion and a real undefined success', () => {
  function search(items: Either<'Miss', number>[]) {
    return firstOf(function* () {
      for (const item of items) yield item
    })
  }
  expectTypeOf(search([])).toEqualTypeOf<
    Outcome<import('./index.ts').AllFailed<('Miss' | Rejected)[]>, number>
  >()
  expect(search([])).toEqual(left({ _tag: 'AllFailed', errors: [] }))
  expect(search([left('Miss')])).toEqual(
    left({ _tag: 'AllFailed', errors: ['Miss'] }),
  )
  expect(search([left('Miss'), right(7)])).toEqual(right(7))
  const found = firstOf(function* () {
    yield right(undefined)
  })
  expectTypeOf(found).toEqualTypeOf<
    Outcome<import('./index.ts').AllFailed<Rejected[]>, undefined>
  >()
  expect(found).toEqual(right(undefined))
})

it('preserves one-sided validation steps without inventing unknown errors or values', () => {
  const checked = validate(function* (check) {
    const value = yield* check(right(3))
    const missing = yield* check(left('Missing'))
    expectTypeOf(missing).toEqualTypeOf<undefined>()
    return value
  })
  expectTypeOf(checked).toEqualTypeOf<
    Either<import('./index.ts').ChecksFailed<'Missing' | Rejected>, number>
  >()
  expect(checked).toEqual(left({ _tag: 'ChecksFailed', errors: ['Missing'] }))
})

it('contains unreadable branch tags, payloads, labels and schema inputs', async () => {
  const cause = new Error('inaccessible')
  const broken = unreadable(right(1), '_tag', cause)
  expect(isLeft(broken)).toBe(false)
  expect(isRight(broken)).toBe(false)
  expect(isSerializedEither(broken)).toBe(false)
  expect(outcomeTag(left(unreadable({ _tag: 'Bad' }, '_tag', cause)))).toBe(
    'Left',
  )
  expect(fromJSON(unreadable(right(1).toJSON(), 'value', cause))).toEqual(
    left(rejected(cause)),
  )
  expect(await parse(eitherSchema(), broken)).toEqual(left(rejected(cause)))
  const proxy = Proxy.revocable({}, {})
  proxy.revoke()
  expect(isSerializedEither(proxy.proxy)).toBe(false)
  expect(outcomeTag(left(proxy.proxy))).toBe('Left')
  expect(await bytes(proxy.proxy as Response)).toEqual(
    left({ _tag: 'StreamReadError', cause: expect.any(TypeError) }),
  )
})

it('retains the input position of a failed getter and still observes remaining promises', async () => {
  const cause = new Error('getter')
  const items = unreadable(
    [right(1), right(2), Promise.reject('later')],
    '1',
    cause,
  )
  expect(await all(items)).toEqual(left(rejected(cause)))
  expect(await collect(items)).toEqual({
    values: [1],
    failures: [left(rejected(cause)), left(rejected('later'))],
  })
  const bad = unreadable(right(42), 'value', cause)
  expect(all([bad])).toEqual(left(rejected(cause)))
  const released = await scoped(async function* () {
    yield* acquire(() => 1, { release: () => left('jam') })
  })
  expect(all([bad, released])).toEqual(
    left(suppressed(rejected(cause), [rejected('jam')])),
  )
  expect(await collect([right(1), Promise.resolve(bad), right(3)])).toEqual({
    values: [1, 3],
    failures: [left(rejected(cause))],
  })
  expect(all(unreadable([right(1)], 'length', cause))).toEqual(
    left(rejected(cause)),
  )
})

it('reads a foreign then exactly once and accepts only its first settlement', async () => {
  await checkProperty(
    'thenable-boundaries',
    fc.property(
      fc.array(fc.constantFrom('resolve', 'reject', 'throw'), {
        minLength: 1,
        maxLength: 6,
      }),
      async (actions) => {
        let reads = 0
        // oxlint-disable-next-line unicorn/no-thenable
        const foreign = Object.defineProperty({}, 'then', {
          get() {
            if (++reads > 1) throw 'read twice'
            return function (
              this: unknown,
              resolve: (value: unknown) => void,
              reject: (cause: unknown) => void,
            ) {
              if (this !== foreign) throw 'receiver'
              for (const action of actions) {
                if (action === 'throw') throw action
                if (action === 'resolve') resolve(right(7))
                else reject(action)
              }
            }
          },
        }) as PromiseLike<Either<never, number>>
        const result = await capture(foreign)
        expect(reads).toBe(1)
        expect(result).toEqual(
          actions[0] === 'resolve' ? right(7) : left(rejected(actions[0])),
        )
      },
    ),
  )
})

it('captures mapper defects and throwing retry options', async () => {
  const cause = new Error('mapper')
  const result = await either(async function* () {
    return yield* attempt(
      async () => {
        throw 'offline'
      },
      () => {
        throw cause
      },
    )
  })
  expect(result).toEqual(left(rejected(cause)))
  expect(
    await retry(
      unreadable({ attempts: 2, on: [] }, 'attempts', cause),
      async function* () {
        return yield* right(1)
      },
    ),
  ).toEqual(left(rejected(cause)))
})

it('joins earlier children when a later task getter fails', async () => {
  const events: string[] = []
  const tasks: ScopeTask<never, number>[] = [
    async (child) => {
      await new Promise<void>((resolve) =>
        child.addEventListener('abort', () => resolve(), { once: true }),
      )
      events.push('closed')
      return right(1)
    },
    () => right(2),
  ]
  const result = await scoped(async function* (signal) {
    const jobs = await signal.forkAll(unreadable(tasks, '1', 'launch')).join()
    events.push('observed')
    return yield* jobs
  })
  expect(result).toEqual(left(rejected('launch')))
  expect(events).toEqual(['closed', 'observed'])
})

it('finishes every release after reentrant cancellation and a revoked proxy defect', async () => {
  const controller = new AbortController()
  const proxy = Proxy.revocable({}, {})
  proxy.revoke()
  const events: string[] = []
  const result = await scoped(controller.signal, async function* () {
    yield* acquire(
      () => 1,
      () => {
        events.push('first')
      },
    )
    yield* acquire(
      () => 2,
      () => {
        events.push('second')
        controller.abort()
        throw proxy.proxy
      },
    )
    return yield* left('Primary')
  })
  expect(events).toEqual(['second', 'first'])
  if (
    result._tag !== 'Left' ||
    typeof result.error !== 'object' ||
    result.error._tag !== 'Suppressed'
  )
    expect.fail('missing cleanup')
  else {
    expect(result.error.error).toBe('Primary')
    expect(result.error.suppressed[0]?.cause).toBe(proxy.proxy)
  }
})

it('reports a failing return on exhaustion, manual close and consumer cancellation', async () => {
  function source<T>(chunk: T): AsyncIterable<T> {
    return {
      async *[Symbol.asyncIterator]() {
        try {
          yield chunk
        } finally {
          // oxlint-disable-next-line no-unsafe-finally
          throw 'close'
        }
      },
    }
  }
  const failure = left({ _tag: 'StreamReadError', cause: 'close' })
  expect(await collectText(source('hello'))).toEqual(failure)
  expect(await bytes(source(Uint8Array.of(1)))).toEqual(failure)
  const iterator = chunks(source(Uint8Array.of(1)))
  await iterator.next()
  const end = await iterator.return()
  expect(end.done).toBe(true)
  expect(end.value).toMatchObject({ _tag: 'Left', error: failure.error })
  const result = await consume(
    ndjson(source(new TextEncoder().encode('42\n'))),
    { each: () => left('stop') },
  )
  if (
    result._tag !== 'Left' ||
    typeof result.error !== 'object' ||
    result.error._tag !== 'StreamReadError'
  )
    expect.fail('missing stream failure')
  else {
    const cause = result.error.cause
    expect(cause).toBeInstanceOf(SuppressedError)
    if (cause instanceof SuppressedError) {
      expect(cause.error).toBe('close')
      expect(cause.suppressed).toBe('stop')
    }
  }
})

it('closes a bounded reader even when looking up return itself fails', async () => {
  const items = {
    [Symbol.iterator]() {
      return unreadable(
        { next: () => ({ done: false as const, value: 1 }) },
        'return',
        'broken return',
      )
    },
  }
  const result = await scoped(async function* (signal) {
    for await (const job of signal.forkEach(items, { concurrency: 1 }, right)) {
      yield* job.result
      break
    }
    return true
  })
  expect(result).toEqual(left(rejected('broken return')))
})

it('preserves one-sided wire and stream payloads', async () => {
  const ok = fromJSON(right(1).toJSON())
  const missing = fromJSON(left('Missing').toJSON())
  expectTypeOf(ok).toEqualTypeOf<Either<Rejected, number>>()
  expectTypeOf(missing).toEqualTypeOf<Either<Rejected | 'Missing', never>>()
  const result = await consume(
    (async function* () {
      yield right(1)
    })(),
    {
      each(n) {
        expectTypeOf(n).toEqualTypeOf<number>()
      },
    },
  )
  expectTypeOf(result).toEqualTypeOf<
    Outcome<
      import('./async.ts').Aborted | import('./stream.ts').StreamError,
      void
    >
  >()
  expect(result._tag).toBe('Right')
})

it('settles a group when reading the completed child outcome fails', async () => {
  const broken = () => unreadable(right(4), 'value', 'unreadable')
  const result = await scoped(async function* (signal) {
    const first = await signal.forkFirst([broken]).join()
    expect(first).toEqual(
      left({ _tag: 'AllFailed', errors: [rejected('unreadable')] }),
    )
    return yield* signal.forkAll([broken])
  })
  expect(result).toEqual(left(rejected('unreadable')))
})

it('closes the source on unreadable stream options and captures bad parent signals', async () => {
  const cause = new Error('options')
  const config = unreadable({ maxChars: 10 }, 'maxChars', cause)
  let closed = 0
  const source = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          return { done: false as const, value: 'item' }
        },
        async return() {
          closed++
          return { done: true as const, value: undefined }
        },
      }
    },
  }
  expect(await collectText(source, config)).toEqual(
    left({ _tag: 'StreamReadError', cause }),
  )
  expect(closed).toBe(1)
  const signal = unreadable(new AbortController().signal, 'aborted', cause)
  const scope = scoped(signal, async function* () {
    return yield* right('never')
  })
  expect(await scope).toEqual(left(rejected(cause)))
})
