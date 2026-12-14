import { expect, it } from 'vitest'

import { scoped } from './combinators.ts'
import { left, right } from './either.ts'

it('keeps named results and domain errors inferred', async () => {
  const result = await scoped(async function* (signal) {
    return yield* await signal.broadcast(
      async function* () {
        yield 1
      },
      {
        async first(items) {
          for await (const item of items) return item satisfies number
          return left('empty' as const)
        },
        label: () => right('upload' as const),
      },
      { maxLag: 1 },
    )
  })
  if (result._tag === 'Right') {
    const packet: { first: number; label: 'upload' } = result.value
    expect(packet).toEqual({ first: 1, label: 'upload' })
  } else throw result.error
})

it('rejects invalid limits and skips acquisition without readers', async () => {
  function source(): AsyncIterable<number> {
    throw new Error('opened')
  }
  for (const limit of [0, -1, 1.5, Infinity, 1]) {
    const result = await scoped(async function* (signal) {
      return yield* await signal.broadcast(source, {}, { maxLag: limit })
    })
    if (limit === 1) expect(result).toEqual(right({}))
    else
      expect(result._tag === 'Left' && result.error).toEqual({
        _tag: 'Rejected',
        cause: expect.any(RangeError),
      })
  }
})

it('retains a source read error alongside a failing iterator return', async () => {
  const broken = new Error('read')
  const cleanup = new Error('close')
  const result = await scoped(async function* (signal) {
    return yield* await signal.broadcast(
      () => ({
        [Symbol.asyncIterator]() {
          return {
            async next(): Promise<IteratorResult<number>> {
              throw broken
            },
            async return(): Promise<IteratorResult<number>> {
              throw cleanup
            },
          }
        },
      }),
      {
        async worker(items) {
          for await (const item of items) return item
          return undefined
        },
      },
      { maxLag: 1 },
    )
  })
  expect(result._tag === 'Left' && result.error).toEqual({
    _tag: 'Suppressed',
    error: { _tag: 'Rejected', cause: broken },
    suppressed: [{ _tag: 'Rejected', cause: cleanup }],
  })
})

it('aborts a pending pull and joins its cleanup before parent settlement', async () => {
  const parent = new AbortController()
  const started = Promise.withResolvers<void>()
  const cleanup = Promise.withResolvers<void>()
  let closed = false
  async function* source(signal: AbortSignal) {
    try {
      started.resolve()
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      )
      signal.throwIfAborted()
      yield 1
    } finally {
      await cleanup.promise
      closed = true
    }
  }
  const job = scoped(parent.signal, async function* (signal) {
    return yield* await signal.broadcast(
      source,
      {
        async worker(items) {
          for await (const item of items) return item
          return undefined
        },
      },
      { maxLag: 1 },
    )
  })
  await started.promise
  parent.abort('stop')
  cleanup.resolve()
  const result = await job
  expect(result._tag === 'Left' && result.error).toEqual({
    _tag: 'Aborted',
    reason: 'stop',
  })
  expect(closed).toBe(true)
})

it('drains a compacted backlog in order, including undefined items', async () => {
  const size = 8_192
  const lag = 2_048
  const resume = Promise.withResolvers<void>()
  const expected = (index: number) => (index % 17 === 0 ? undefined : index)
  async function* source() {
    for (let i = 0; i < size; i++) {
      if (i === lag - 1) resume.resolve()
      yield expected(i)
    }
  }
  const outcome = await scoped(async function* (signal) {
    return yield* await signal.broadcast(
      source,
      {
        async slow(items) {
          await resume.promise
          let count = 0
          for await (const item of items) expect(item).toBe(expected(count++))
          return count
        },
      },
      { maxLag: lag },
    )
  })
  expect(outcome._tag === 'Right' && outcome.value.slow).toBe(size)
})

it('resumes a full broadcast when a stalled reader retires without pulling', async () => {
  const retire = Promise.withResolvers<void>()
  const outcome = await scoped(async function* ({ broadcast }) {
    return yield* await broadcast(
      async function* () {
        yield 1
        yield 2
        yield 3
      },
      {
        async stalled() {
          await retire.promise
          return 'closed'
        },
        async draining(items) {
          const seen = []
          for await (const item of items) {
            seen.push(item)
            if (item === 1) retire.resolve()
          }
          return seen
        },
      },
      { maxLag: 1 },
    )
  })
  expect(outcome).toEqual(right({ stalled: 'closed', draining: [1, 2, 3] }))
})
