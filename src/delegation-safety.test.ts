import { expect, it } from 'vitest'

import { acquire, left, resource, right, scoped, spawn } from './index.ts'
import { bytes, chunks, collectText, consume, lines } from './stream.ts'

const open = () => 42
const close = () => {}
const book = resource(open, close)

it('rejects missing and invented replies at the suspended expression', async () => {
  for (const reply of [undefined, 42, { done: true, value: 42 }]) {
    const events: string[] = []
    for (const request of [acquire(open, close), spawn(() => right(1)), book]) {
      const cursor = (async function* () {
        try {
          yield* request
          events.push('continued')
        } finally {
          events.push('closed')
        }
      })()
      expect((await cursor.next()).done).toBe(false)
      await expect(cursor.next(reply)).rejects.toThrow(TypeError)
    }
    expect(events).toEqual(['closed', 'closed', 'closed'])
  }
})

it('cannot deliver undefined when another reference closes a pending cursor', async () => {
  const request = acquire(open, close)
  const alias = request[Symbol.asyncIterator]()
  const owner = (async function* () {
    return yield* request
  })()
  await owner.next()
  await alias.return?.()
  await expect(owner.next()).rejects.toThrow(TypeError)
  expect(await alias.next()).toEqual({ done: true, value: undefined })
})

it('requires a runner even for a synchronous leaf or a nested factory', () => {
  let starts = 0
  for (const desc of [
    book,
    book.shared(),
    resource(() => {
      starts++
      return new DisposableStack()
    }),
  ]) {
    const cursor = (function* () {
      return yield* desc
    })()
    expect(cursor.next().done).toBe(false)
    expect(() => cursor.next()).toThrow(TypeError)
  }
  expect(starts).toBe(0)
})

it('recognizes the reply independently of its payload', async () => {
  const released: unknown[] = []
  const empty = resource(
    () => undefined,
    (value) => {
      released.push(value)
    },
  )
  const nested = resource(function* () {
    return yield* empty
  })
  const handle = left('data')
  const result = await scoped(async function* () {
    const a = yield* nested
    const b = yield* acquire(
      () => right(handle),
      (value) => {
        released.push(value)
      },
    )
    return [a, b]
  })
  expect(result).toEqual(right([undefined, handle]))
  expect(released).toEqual([handle, undefined])
})

// TypeScript only sees an unrestricted optional-reply generator in here.
async function forward<T, N>(
  source: AsyncGenerator<T, void, N | undefined>,
  each: () => void,
) {
  await consume(source, { each })
  return source
}

it('rejects a draining wrapper even when it discards the outcome and cleanup fails', async () => {
  const events: string[] = []
  const failure = new Error('release')
  async function* lease() {
    try {
      yield* acquire(open, close)
      events.push('used')
    } finally {
      await Promise.resolve()
      events.push('closed')
      await Promise.reject(failure)
    }
  }
  await expect(
    forward(lease(), () => {
      events.push('item')
    }),
  ).rejects.toMatchObject({
    error: failure,
    suppressed: expect.any(TypeError),
  })
  expect(events).toEqual(['closed'])
})

it('keeps a delegated cleanup refusal and an outer close defect in order', async () => {
  const failure = new Error('outer')
  async function* source() {
    try {
      try {
        yield* book
      } finally {
        yield* left('locked')
      }
    } finally {
      await Promise.reject(failure)
    }
  }
  await expect(forward(source(), () => {})).rejects.toMatchObject({
    error: failure,
    suppressed: { error: 'locked', suppressed: expect.any(TypeError) },
  })
})

it('rejects the request before stream conversion, including through layered readers', async () => {
  const failure = new Error('release')
  async function* source(): AsyncGenerator<unknown, void, unknown> {
    try {
      yield* book
    } finally {
      await Promise.reject(failure)
    }
  }
  for (const run of [
    () => bytes(source()),
    () => consume(chunks(source()), { each: close }),
    () => consume(lines(source()), { each: close }),
    () => collectText(source() as AsyncIterable<string>),
  ]) {
    await expect(run()).rejects.toMatchObject({
      error: failure,
      suppressed: expect.any(TypeError),
    })
  }
})

it('permits ordinary Owned records, unopened requests and descriptions as data', async () => {
  const prepared = acquire(open, close)
  const record = {
    get _tag(): never {
      throw new Error('read tag')
    },
  }
  const values: unknown[] = []
  const source = async function* () {
    yield { _tag: 'Owned' }
    yield record
    yield prepared
    yield book
  }
  expect(
    await consume(source(), {
      each(v) {
        values.push(v)
      },
    }),
  ).toEqual(right(undefined))
  expect(values).toHaveLength(4)
  expect(values[1]).toBe(record)
  expect(values[2]).toBe(prepared)
  expect(values[3]).toBe(book)
  expect(
    await scoped(async function* () {
      return yield* prepared
    }),
  ).toEqual(right(42))
})

it('still reports ordinary TypeErrors as stream failures', async () => {
  const cause = new TypeError(
    'Delegate resources, acquire and spawn inside a scope',
  )
  const source = {
    async *[Symbol.asyncIterator]() {
      yield 1
      throw cause
    },
  }
  expect(await consume(source, { each: close })).toEqual(
    left({ _tag: 'StreamReadError', cause }),
  )
})

it.each(['select', 'forkEach', 'sync', 'broadcast'])(
  'closes the source before %s can dispatch a request as data',
  async (mode) => {
    const events: string[] = []
    const failure = new Error('jam')
    function failClose(): never {
      events.push('closed')
      throw failure
    }
    async function* source(): AsyncGenerator<unknown, void, unknown> {
      try {
        yield* book
        events.push('used')
      } finally {
        failClose()
      }
    }
    function* sync(): Generator<unknown, void, unknown> {
      try {
        yield* book
        events.push('used')
      } finally {
        failClose()
      }
    }
    const result = await scoped(async function* (s) {
      if (mode === 'select') {
        for await (const _ of s.select({ source })) events.push('item')
      } else if (mode === 'broadcast') {
        yield* s.broadcast(
          source,
          {
            async reader(rows) {
              for await (const _ of rows) events.push('item')
            },
          },
          { maxLag: 1 },
        )
      } else {
        const items = mode === 'sync' ? sync() : source()
        const jobs = s.forkEach(items, { concurrency: 1 }, () =>
          right(events.push('worker')),
        )
        for await (const _ of jobs) events.push('item')
      }
    })
    expect(events).toEqual(['closed'])
    expect(result).toMatchObject(
      left({
        _tag: 'Suppressed',
        error: { _tag: 'Rejected', cause: expect.any(TypeError) },
        suppressed: [{ cause: { _tag: 'Rejected', cause: failure } }],
      }),
    )
  },
)

it('claims a forwarded instruction once before its factory suspends', async () => {
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  let calls = 0
  const request = acquire(async () => {
    calls++
    started.resolve()
    await resume.promise
    return 42
  }, close)
  const cursor = request[Symbol.asyncIterator]()
  const step = await cursor.next()
  if (step.done) throw new Error('Expected suspension')
  const instruction = step.value
  async function* relay() {
    const reply: unknown = yield instruction
    return (await cursor.next(reply)).value
  }
  const first = scoped(relay)
  await started.promise
  const second = scoped(relay)
  resume.resolve()
  expect(await first).toEqual(right(42))
  expect(await second).toMatchObject(
    left({ _tag: 'Rejected', cause: expect.any(TypeError) }),
  )
  expect(calls).toBe(1)
})

it('does not inspect the prototype of data to detect a pending instruction', async () => {
  let traps = 0
  const record = new Proxy(
    {},
    {
      getPrototypeOf() {
        traps++
        throw new Error('not a protocol hook')
      },
    },
  )
  async function* rows() {
    yield record
  }
  let received: unknown
  const result = await scoped(async function* (s) {
    for await (const [, item] of s.select({ rows })) received = item
    return yield* right('done')
  })
  expect(result).toEqual(right('done'))
  expect(received).toBe(record)
  expect(traps).toBe(0)
})

it('rejects crossed runner replies and releases both handles', async () => {
  const freed: number[] = []
  const start = (id: number) =>
    acquire(
      () => id,
      (n) => {
        freed.push(n)
      },
    )[Symbol.asyncIterator]()
  const a = start(1)
  const b = start(2)
  const first = await a.next()
  const second = await b.next()
  if (first.done || second.done) throw new Error('Expected suspension')
  const result = await scoped(async function* () {
    const reply: unknown = yield first.value
    yield second.value
    await b.next(reply)
    return 'continued'
  })
  expect(result).toMatchObject(
    left({ _tag: 'Rejected', cause: expect.any(TypeError) }),
  )
  expect(freed).toEqual([2, 1])
})
