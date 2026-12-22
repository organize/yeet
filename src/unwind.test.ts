import { expect, expectTypeOf, it } from 'vitest'

import {
  acquire,
  either,
  scoped,
  left,
  right,
  rejected,
  suppressed,
  resource,
  firstOf,
  attempt,
  type Either,
  type Exit,
  type Rejected,
} from './index.ts'

it('extracts a refusal without changing identity, inference or cleanup', async () => {
  const refusal = left('missing')
  function* read() {
    return yield* refusal
  }
  async function* load() {
    return yield* read()
  }
  const sequential = either(read)
  const nested = await either(async function* () {
    yield* load()
    throw new Error('continued after failure')
  })
  expectTypeOf(nested).toEqualTypeOf<Either<'missing' | Rejected, never>>()
  expect(sequential).toBe(refusal)
  expect(nested).toBe(refusal)
  for (const suspend of [true, false]) {
    async function* fetch() {
      try {
        return yield* load()
      } finally {
        if (suspend) yield* left('second')
        else await Promise.reject('jam')
      }
    }
    const result = await either(async function* () {
      return yield* fetch()
    })
    expect(result).toEqual(
      left(
        rejected(suppressed('missing', [suspend ? 'second' : rejected('jam')])),
      ),
    )
  }
})

it('unwinds every sync and async finally without resuming a failed delegation', async () => {
  const events: string[] = []
  const sync = either(function* () {
    try {
      try {
        return yield* left('primary')
      } finally {
        events.push('inner')
        yield* left('cleanup')
        events.push('unreachable')
      }
    } finally {
      events.push('outer')
      yield* left('second')
    }
  })
  expectTypeOf(sync).toEqualTypeOf<
    Either<'primary' | 'cleanup' | 'second' | Rejected, never>
  >()
  expect(events).toEqual(['inner', 'outer'])
  expect(sync).toEqual(
    left(rejected(suppressed('primary', ['cleanup', 'second']))),
  )
  events.length = 0
  const result = await either(async function* () {
    try {
      try {
        return yield* left('primary')
      } finally {
        events.push('inner')
        yield* left('cleanup')
        events.push('unreachable')
      }
    } finally {
      events.push('outer')
      yield* left('second')
    }
  })
  expect(result).toEqual(sync)
  expect(events).toEqual(['inner', 'outer'])
})

it('never resumes the caller after a delegated finally suspends', async () => {
  const events: string[] = []
  const failure = left('primary')
  async function* child() {
    try {
      return yield* failure
    } finally {
      try {
        yield right(1)
      } finally {
        events.push('inner')
      }
    }
  }
  async function* parent() {
    try {
      yield* child()
      events.push('unreachable')
    } finally {
      events.push('outer')
    }
  }
  expect(await either(parent)).toBe(failure)
  expect(events).toEqual(['inner', 'outer'])
  events.length = 0
  expect(await scoped(parent)).toBe(failure)
  expect(events).toEqual(['inner', 'outer'])
})

it('finishes successful yielded steps and keeps the original failure by identity', async () => {
  const failure = left('primary')
  const events: number[] = []
  const result = await scoped(async function* () {
    try {
      return yield* failure
    } finally {
      events.push(yield* right(1))
      events.push(yield* attempt(async () => 2))
    }
  })
  expectTypeOf(result).toEqualTypeOf<Exit<'primary', never>>()
  expect(result).toBe(failure)
  expect(events).toEqual([1, 2])
})

it('orders cleanup yields, disposal and typed releases without widening ordinary scopes', async () => {
  const events: string[] = []
  const result = await scoped(async function* () {
    yield* acquire(() => 1, {
      release: () => {
        events.push('release')
        return left('flush')
      },
    })
    try {
      await using _handle = {
        async [Symbol.asyncDispose]() {
          events.push('dispose')
        },
      }
      try {
        return yield* left('primary')
      } finally {
        yield* left('cleanup')
      }
    } finally {
      events.push('outer')
      yield* attempt(async () => {
        throw 'broken'
      })
    }
  })
  expectTypeOf(result).toEqualTypeOf<
    Exit<'primary' | 'cleanup', never, unknown, unknown, 'flush'>
  >()
  expect(result).toEqual(
    left(
      suppressed('primary', [rejected('cleanup'), rejected('broken'), 'flush']),
    ),
  )
  expect(events).toEqual(['dispose', 'outer', 'release'])
})

it('keeps cancellation primary and runs outer cleanup after a failed finalizer', async () => {
  const parent = new AbortController()
  const events: string[] = []
  const result = await scoped(parent.signal, async function* () {
    try {
      try {
        parent.abort('stop')
        yield right(1)
      } finally {
        yield* left('cleanup')
      }
    } finally {
      events.push('outer')
    }
  })
  expectTypeOf(result).toEqualTypeOf<Exit<'cleanup', void>>()
  expect(result).toEqual(
    left(
      suppressed({ _tag: 'Aborted', reason: 'stop' }, [rejected('cleanup')]),
    ),
  )
  expect(events).toEqual(['outer'])
})

it('closes nested resource builders even when their guard and cleanup both fail', async () => {
  const events: string[] = []
  const item = resource(function* () {
    try {
      try {
        return yield* left('denied')
      } finally {
        yield* left('cleanup')
      }
    } finally {
      events.push('outer')
    }
  })
  const result = await scoped(async function* () {
    return yield* acquire(item)
  })
  expect(result).toEqual(left(suppressed('denied', [rejected('cleanup')])))
  expect(events).toEqual(['outer'])
})

it('closes a fallback search without considering finally yields as candidates', () => {
  const events: string[] = []
  expect(
    firstOf(function* () {
      try {
        try {
          yield right(1)
        } finally {
          yield left('ignored')
        }
      } finally {
        events.push('outer')
      }
    }),
  ).toEqual(right(1))
  expect(events).toEqual(['outer'])
})
