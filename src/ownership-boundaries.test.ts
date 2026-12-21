import { expect, expectTypeOf, it } from 'vitest'

import {
  type Exit,
  type InferE,
  type Suppressed,
  type ScopeSignal,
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

async function* open(s: ScopeSignal) {
  return yield* s.acquire(() => 'lease', { release: () => left(jam) })
}

it.each([false, true])(
  'keeps the release in the owner’s exit through extraction (recall %s)',
  async (stop) => {
    const result = await scoped(async function* (s) {
      const value = yield* open(s)
      if (stop) return yield* left(recall)
      return value
    })
    expectTypeOf(result).toEqualTypeOf<
      Exit<typeof recall, 'lease', unknown, unknown, typeof jam>
    >()
    expect(result).toEqual(stop ? left(suppressed(recall, [jam])) : left(jam))
  },
)

it('recovers a release only after its child closes', async () => {
  const result = await scoped(async function* (s) {
    const receipt = s.fork(async function* (child) {
      const lease = yield* open(child)
      return lease.length
    })
    return yield* recover(receipt, { Jammed: () => right('repair') })
  })
  expectTypeOf<Extract<InferE<typeof result>, typeof jam>>().toBeNever()
  expect(result).toEqual(right('repair'))
})

it('removes handled worker tags only from direct failures', async () => {
  const result = await scoped(async function* (s) {
    const jobs = s.forkEach(
      [1],
      { concurrency: 1 },
      async function* (_, child) {
        yield* open(child)
        return yield* left(recall)
      },
    )
    for await (const { result } of jobs) {
      yield* recover(result, {
        Recalled: () => right(undefined),
        Jammed: () => right(undefined),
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
    Extract<Combined['suppressed'][number], typeof jam>
  >().toEqualTypeOf<typeof jam>()
  expect(result).toEqual(left(suppressed(recall, [jam])))
})

it.each(['captured', 'free'] as const)(
  'owns %s acquisition at delegation',
  async (mode) => {
    const events: string[] = []
    const result = await scoped(async function* (parent) {
      const { acquire: prepare } = mode === 'captured' ? parent : { acquire }
      const request = prepare(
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
      expectTypeOf(await job).toEqualTypeOf<
        Exit<never, number, unknown, unknown, typeof jam>
      >()
      return yield* recover(job, {
        Jammed: () => {
          events.push('repair')
          return right(2)
        },
      })
    })
    expectTypeOf<Extract<InferE<typeof result>, typeof jam>>().toBeNever()
    expect(result).toEqual(right(2))
    expect(events).toEqual(['open', 'close', 'repair'])
  },
)

it.each(['captured', 'free'] as const)(
  'owns %s spawn at delegation',
  async (mode) => {
    const result = await scoped(async function* (parent) {
      const { spawn: prepare } = mode === 'captured' ? parent : { spawn }
      const request = prepare(() => left(expired))
      const job = parent.fork(async function* () {
        yield* request
        return 1
      })
      return yield* recover(job, { Expired: () => right(2) })
    })
    expectTypeOf<Extract<InferE<typeof result>, typeof expired>>().toBeNever()
    expect(result).toEqual(right(2))
  },
)

it('cancels a captured monitor and releases its lease before the child can be recovered', async () => {
  const events: string[] = []
  const result = await scoped(async function* (parent) {
    const lease = parent.acquire(() => 1, {
      release: () => {
        events.push('release')
        return left(jam)
      },
    })
    const monitor = parent.spawn(async (signal) => {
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
    return yield* recover(job, {
      Jammed: () => {
        events.push('repair')
        return right(2)
      },
    })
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
  const lease = resource
    .scoped(async function* (owner) {
      yield* owner.spawn(async () => {
        await gate.promise
        events.push('expired')
        return left(expired)
      })
      return yield* owner.acquire(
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
    })
    .shared()
  const nested = resource(function* () {
    return yield* lease
  })
  const outcome = await scoped(async function* (s) {
    const pair = yield* s.acquire(resource([lease, nested]))
    events.push('use')
    gate.resolve()
    await new Promise<void>((resolve) =>
      s.addEventListener('abort', () => resolve(), { once: true }),
    )
    return pair
  })
  expectTypeOf(outcome).toEqualTypeOf<
    Exit<typeof expired | typeof jam, [42, 42], unknown, unknown, typeof jam>
  >()
  expect(outcome).toEqual(left(suppressed(expired, [jam])))
  expect(events).toEqual(['open', 'use', 'expired', 'close'])
})

it('rejects a cycle across suspended shared builders', async () => {
  const a: Resource<never, number> = resource
    .scoped(async function* (s) {
      await Promise.resolve()
      return yield* s.acquire(b)
    })
    .shared()
  const b: Resource<never, number> = resource
    .scoped(async function* (s) {
      await Promise.resolve()
      return yield* s.acquire(a)
    })
    .shared()
  const result = await scoped(async function* (s) {
    return yield* s.acquire(resource([a, b]))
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
    const desc = resource.scoped(async function* (s) {
      const lease = yield* s.acquire(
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
    const outcome = await scoped(parent.signal, async function* (s) {
      yield* s.acquire(desc)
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
