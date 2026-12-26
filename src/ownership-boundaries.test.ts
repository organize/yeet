import { expect, expectTypeOf, it } from 'vitest'

import { cleanupFailed } from './async.ts'
import {
  type Exit,
  type InferE,
  type Suppressed,
  type Resource,
  acquire,
  spawn,
  either,
  left,
  right,
  scoped,
  suppressed,
  recover,
  resource,
} from './index.ts'

const jam = { _tag: 'Jammed' } as const
const recall = { _tag: 'Recalled' } as const
const expired = { _tag: 'Expired' } as const

async function* open() {
  return yield* acquire(() => 'lease', { release: () => left(jam) })
}

it.each([false, true])(
  'keeps the release in the owner’s exit through extraction (recall %s)',
  async (stop) => {
    const result = await scoped(async function* () {
      const value = yield* open()
      if (stop) return yield* left(recall)
      return value
    })
    expectTypeOf(result).toEqualTypeOf<
      Exit<typeof recall, 'lease', unknown, unknown, typeof jam>
    >()
    expect(result).toEqual(
      stop ? left(suppressed(recall, [jam])) : left(cleanupFailed([jam])),
    )
  },
)

it('recovers a release only after its child closes', async () => {
  const result = await scoped(async function* (s) {
    const receipt = s.fork(async function* () {
      const lease = yield* open()
      return lease.length
    })
    const answer = await receipt.join()
    if (
      answer._tag === 'Left' &&
      answer.error._tag === 'CleanupFailed' &&
      answer.error.failures.every(({ cause }) => cause._tag === 'Jammed')
    )
      return 'repair'
    return yield* answer
  })
  expectTypeOf<Extract<InferE<typeof result>, typeof jam>>().toBeNever()
  expect(result).toEqual(right('repair'))
})

it('removes handled worker tags only from direct failures', async () => {
  const result = await scoped(async function* (s) {
    const jobs = s.forkEach([1], { concurrency: 1 }, async function* () {
      yield* open()
      return yield* left(recall)
    })
    for await (const { result } of jobs) {
      yield* recover(result, {
        Recalled: () => right(undefined),
      })
    }
  })
  type Failure = InferE<typeof result>
  type Combined = Extract<Failure, Suppressed>
  expectTypeOf<Extract<Failure, typeof recall | typeof jam>>().toBeNever()
  expectTypeOf<Extract<Combined['error'], typeof recall>>().toEqualTypeOf<
    typeof recall
  >()
  expectTypeOf<
    Extract<Combined['suppressed'][number]['cause'], typeof jam>
  >().toEqualTypeOf<typeof jam>()
  expect(result).toEqual(left(suppressed(recall, [jam])))
})

it('owns acquisition at delegation', async () => {
  const events: string[] = []
  const result = await scoped(async function* (parent) {
    const request = acquire(
      (owner) => {
        events.push('open')
        return owner
      },
      {
        release: () => {
          events.push('close')
          return left(jam)
        },
      },
    )
    async function* use() {
      return yield* request
    }
    const job = parent.fork(async function* (child) {
      expect(yield* use()).toBe(child)
      return 1
    })
    expectTypeOf(await job.join()).toEqualTypeOf<
      Exit<never, number, unknown, unknown, typeof jam>
    >()
    const answer = await job.join()
    if (
      answer._tag === 'Left' &&
      answer.error._tag === 'CleanupFailed' &&
      answer.error.failures.every(({ cause }) => cause._tag === 'Jammed')
    ) {
      events.push('repair')
      return 2
    }
    return yield* answer
  })
  expectTypeOf<Extract<InferE<typeof result>, typeof jam>>().toBeNever()
  expect(result).toEqual(right(2))
  expect(events).toEqual(['open', 'close', 'repair'])
})

it('owns spawn at delegation', async () => {
  const result = await scoped(async function* (parent) {
    const request = spawn(() => left(expired))
    const job = parent.fork(async function* () {
      yield* request
      return 1
    })
    return yield* recover(job.join(), { Expired: () => right(2) })
  })
  expectTypeOf<Extract<InferE<typeof result>, typeof expired>>().toBeNever()
  expect(result).toEqual(right(2))
})

it('cancels a captured monitor and releases its lease before the child can be recovered', async () => {
  const events: string[] = []
  const result = await scoped(async function* (parent) {
    const lease = acquire(() => 1, {
      release: () => {
        events.push('release')
        return left(jam)
      },
    })
    const monitor = spawn(async (signal) => {
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      )
      events.push('stop')
      return right(undefined)
    })
    const job = parent.fork(async function* () {
      yield* lease
      yield* monitor
      return 1
    })
    const answer = await job.join()
    if (
      answer._tag === 'Left' &&
      answer.error._tag === 'CleanupFailed' &&
      answer.error.failures.every(({ cause }) => cause._tag === 'Jammed')
    ) {
      events.push('repair')
      return 2
    }
    return yield* answer
  })
  expectTypeOf<Extract<InferE<typeof result>, typeof jam>>().toBeNever()
  expect(result).toEqual(right(2))
  expect(events).toEqual(['stop', 'release', 'repair'])
})

it('never returns an undefined handle when a request is delegated twice', async () => {
  let starts = 0
  for (const request of [
    acquire(
      () => ++starts,
      () => {},
    ),
    spawn(() => right(++starts)),
  ]) {
    const first = await scoped(async function* () {
      yield* request
    })
    const second = await scoped(async function* () {
      return yield* request
    })
    expect(first).toEqual(right(undefined))
    expect(second).toMatchObject(
      left({ _tag: 'Rejected', cause: expect.any(TypeError) }),
    )
  }
  expect(starts).toBe(2)
})

it('rejects owned requests in sequential runners before starting work', async () => {
  const events: string[] = []
  for (const request of [
    acquire(
      () => events.push('open'),
      () => {},
    ),
    spawn(() => right(events.push('start'))),
  ]) {
    // @ts-expect-error a sequential runner cannot own cleanup or a dependent task
    const pending = either(async function* () {
      try {
        yield* request
      } finally {
        events.push('finally')
      }
    })
    expect(await Promise.resolve(pending)).toMatchObject({
      _tag: 'Left',
      error: { _tag: 'Rejected', cause: expect.any(TypeError) },
    })
  }
  expect(events).toEqual(['finally', 'finally'])
})

it('retains a monitor and the typed release of a shared async builder', async () => {
  const events: string[] = []
  const gate = Promise.withResolvers<void>()
  const lease = resource(async function* () {
    yield* spawn(async () => {
      await gate.promise
      events.push('expired')
      return left(expired)
    })
    return yield* acquire(
      () => {
        events.push('open')
        return 42 as const
      },
      {
        release: () => {
          events.push('close')
          return left(jam)
        },
      },
    )
  }).shared()
  const nested = resource(function* () {
    return yield* lease
  })
  const outcome = await scoped(async function* (s) {
    const pair = yield* resource([lease, nested])
    events.push('use')
    gate.resolve()
    await new Promise<void>((resolve) =>
      s.addEventListener('abort', () => resolve(), { once: true }),
    )
    return pair
  })
  expectTypeOf(outcome).toEqualTypeOf<
    Exit<typeof expired, [42, 42], unknown, unknown, typeof jam>
  >()
  expect(outcome).toEqual(left(suppressed(expired, [jam])))
  expect(events).toEqual(['open', 'use', 'expired', 'close'])
})

it('rejects a cycle across suspended shared builders', async () => {
  const a: Resource<never, number> = resource(async function* () {
    await Promise.resolve()
    return yield* b
  }).shared()
  const b: Resource<never, number> = resource(async function* () {
    await Promise.resolve()
    return yield* a
  }).shared()
  const result = await scoped(async function* () {
    return yield* resource([a, b])
  })
  expect(result).toMatchObject({
    error: { _tag: 'Rejected', cause: expect.any(TypeError) },
  })
})

it.each(['echo', 'defect', 'success'] as const)(
  'joins a pending async builder after cancellation (%s)',
  async (mode) => {
    const parent = new AbortController()
    const release: string[] = []
    const desc = resource(async function* () {
      const lease = yield* acquire(
        () => 1,
        () => {
          release.push('close')
        },
      )
      parent.abort('stop')
      await Promise.resolve()
      if (mode === 'success') return lease
      throw mode === 'echo' ? 'stop' : 'other'
    })
    const outcome = await scoped(parent.signal, async function* () {
      yield* desc
      release.push('used')
    })
    const primary = { _tag: 'Aborted', reason: 'stop' }
    expect(outcome).toEqual(
      left(
        mode === 'defect'
          ? suppressed(primary, [{ _tag: 'Rejected', cause: 'other' }])
          : primary,
      ),
    )
    expect(release).toEqual(['close'])
  },
)

it('carries unstarted work across a completed scope without moving its failures', async () => {
  const events: string[] = []
  const prepared = await scoped(async function* () {
    yield* right(undefined)
    return {
      lease: acquire(
        (owner) => {
          events.push('open')
          return owner
        },
        {
          release: () => {
            events.push('close')
            return left(jam)
          },
        },
      ),
      monitor: spawn(() => {
        events.push('start')
        return left(expired)
      }),
    }
  })
  expectTypeOf<
    Extract<InferE<typeof prepared>, typeof jam | typeof expired>
  >().toBeNever()
  expect(events).toEqual([])
  if (prepared._tag === 'Left')
    throw new Error('unexpected preparation failure')
  const result = await scoped(async function* (owner) {
    expect(yield* prepared.value.lease).toBe(owner)
    yield* prepared.value.monitor
  })
  expectTypeOf(result).toEqualTypeOf<
    Exit<typeof expired, void, unknown, unknown, typeof jam>
  >()
  expect(result).toEqual(left(suppressed(expired, [jam])))
  expect(events).toEqual(['open', 'start', 'close'])
})

it('keeps the failed child and its typed cleanup exactly once during a successful return', async () => {
  const closing = Promise.withResolvers<void>()
  const outcome = await scoped(async function* (owner) {
    yield* spawn(async function* () {
      yield* acquire(() => 'lease', {
        release: async () => {
          closing.resolve()
          // The child has failed and detached its parent abort listener.
          // Its exit reaches the parent only during the shutdown join.
          await new Promise<void>((resolve) =>
            owner.addEventListener('abort', () => resolve(), { once: true }),
          )
          return left(jam)
        },
      })
      return yield* left(expired)
    })
    await closing.promise
    return 42
  })
  expectTypeOf(outcome).toEqualTypeOf<
    Exit<typeof expired, number, unknown, unknown, typeof jam>
  >()
  expect(outcome).toEqual(left(suppressed(expired, [jam])))
})

it('preserves a final dependent rejection once with or without a return value', async () => {
  const cause = new Error('lost')
  for (const explicit of [true, false]) {
    const result = await scoped(async function* () {
      yield* spawn(() => {
        throw cause
      })
      if (explicit) return 42
      return
    })
    expect(result).toEqual(left({ _tag: 'Rejected', cause }))
  }
})

it('keeps a published refusal through cancellation in a suspended finally', async () => {
  const unwinding = Promise.withResolvers<void>()
  const outcome = await scoped(async function* () {
    yield* spawn(async function* (child) {
      try {
        return yield* left(expired)
      } finally {
        unwinding.resolve()
        await new Promise<void>((resolve) =>
          child.addEventListener('abort', () => resolve(), { once: true }),
        )
      }
    })
    await unwinding.promise
  })
  expect(outcome).toEqual(left(expired))
})

it('starts grouped work on the named owner before the result is delegated elsewhere', async () => {
  const events: string[] = []
  const result = await scoped(async function* (parent) {
    const group = parent.forkAll({
      print: () => {
        events.push('print')
        return right(42)
      },
    })
    events.push('prepared')
    return yield* parent.fork(async function* () {
      events.push('read')
      return yield* group
    })
  })
  expectTypeOf(result).toEqualTypeOf<Exit<never, { print: number }>>()
  expect(result).toEqual(right({ print: 42 }))
  expect(events).toEqual(['print', 'prepared', 'read'])
})
