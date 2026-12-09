import { expect, it } from 'vitest'

import { either, ensure, right, type Either } from './flow.ts'

it('infers yielded and returned errors and closes a short-circuited flow', () => {
  const events: string[] = []
  const run = (n: number): Either<'Negative' | 'Zero', number> =>
    either(function* (raise) {
      try {
        yield* ensure(n >= 0, () => 'Negative' as const)
        if (!n) return raise('Zero' as const)
        return yield* right(n)
      } finally {
        events.push('closed')
      }
    })
  expect(run(-1)).toMatchObject({ _tag: 'Left', error: 'Negative' })
  expect(run(0)).toMatchObject({ _tag: 'Left', error: 'Zero' })
  expect(run(1)).toMatchObject({ _tag: 'Right', value: 1 })
  expect(events).toHaveLength(3)
})

it('awaits async teardown and preserves captured and uncaught errors', async () => {
  const events: string[] = []
  const cause = new Error('offline')
  const result = await either(async function* (raise) {
    try {
      return yield* await raise.capture(Promise.reject(cause))
    } finally {
      await Promise.resolve()
      events.push('closed')
    }
  })
  expect(events).toEqual(['closed'])
  expect(result).toMatchObject({
    _tag: 'Left',
    error: { _tag: 'Rejected', cause },
  })
  await expect(
    either(async function* () {
      yield* right(1)
      throw cause
    }),
  ).rejects.toBe(cause)
})
