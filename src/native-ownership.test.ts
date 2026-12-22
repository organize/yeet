import { expect, expectTypeOf, it } from 'vitest'

import {
  attempt,
  collect,
  either,
  left,
  rejected,
  resource,
  right,
  scoped,
  suppressed,
  type Either,
  type Exit,
  type Rejected,
  type ScopeSignal,
} from './index.ts'

function ticket(events: string[], name = 'ticket') {
  let open = true
  return {
    read: () => (open ? name : 'closed'),
    async [Symbol.asyncDispose]() {
      await Promise.resolve()
      events.push(`close ${name}`)
      open = false
    },
  }
}

it('delegation borrows a block, returning a handle lets a closed value escape', async () => {
  const events: string[] = []
  async function* read() {
    await using t = yield* attempt(() => ticket(events))
    events.push(t.read())
    return t
  }
  const result = await either(async function* () {
    const t = yield* read()
    events.push(t.read())
    return t.read()
  })
  expectTypeOf(result).toEqualTypeOf<Either<Rejected, string>>()
  expect(result).toEqual(right('closed'))
  expect(events).toEqual(['ticket', 'close ticket', 'closed'])
})

it('the same child sees a different lifetime with block and scope ownership', async () => {
  for (const owner of ['block', 'scope'] as const) {
    const events: string[] = []
    const result = await scoped(async function* (s) {
      async function* start(t: ReturnType<typeof ticket>) {
        yield* s.spawn(async (child) => {
          await new Promise<void>((resolve) =>
            child.addEventListener('abort', () => resolve(), { once: true }),
          )
          events.push(`child saw ${t.read()}`)
          return right(undefined)
        })
      }
      if (owner === 'block') {
        await using t = ticket(events)
        yield* start(t)
      } else {
        const t = yield* s.acquire(() => ticket(events))
        yield* start(t)
      }
      return yield* left('stop')
    })
    expect(result).toEqual(left('stop'))
    expect(events).toEqual(
      owner === 'block'
        ? ['close ticket', 'child saw closed']
        : ['child saw ticket', 'close ticket'],
    )
  }
})

it('moves a partially built graph only when the owner accepts the handoff', async () => {
  for (const mode of ['fail', 'cancel', 'commit'] as const) {
    const events: string[] = []
    const parent = new AbortController()
    async function* assemble(s: ScopeSignal) {
      await using stage = new AsyncDisposableStack()
      const a = stage.use(ticket(events, 'a'))
      if (mode === 'fail') return yield* left('offline')
      stage.use(ticket(events, 'b'))
      if (mode === 'cancel') parent.abort('stop')
      yield* s.acquire(() => stage.move())
      events.push(`moved ${stage.disposed}`)
      return a
    }
    const result = await scoped(parent.signal, async function* (s) {
      const t = yield* assemble(s)
      events.push(`use ${t.read()}`)
      return t.read()
    })
    expectTypeOf(result).toEqualTypeOf<Exit<'offline', string>>()
    if (mode === 'fail') {
      expect(result).toEqual(left('offline'))
      expect(events).toEqual(['close a'])
    } else if (mode === 'cancel') {
      expect(result).toEqual(left({ _tag: 'Aborted', reason: 'stop' }))
      expect(events).toEqual(['close b', 'close a'])
    } else {
      expect(result).toEqual(right('a'))
      expect(events).toEqual(['moved true', 'use a', 'close b', 'close a'])
    }
  }
})

it('can let a scope own a suspended async generator with lexical disposables', async () => {
  const events: string[] = []
  async function* booth() {
    await using t = ticket(events)
    yield t
    events.push('resumed')
  }
  const result = await scoped(async function* (s) {
    const cursor = yield* s.acquire(booth)
    const step = await cursor.next()
    if (step.done) return yield* left('missing')
    events.push(step.value.read())
    return yield* left('stop')
  })
  expect(result).toEqual(left('stop'))
  expect(events).toEqual(['ticket', 'close ticket'])
})

it('native async iterator disposal asks for return only once', async () => {
  const events: string[] = []
  async function* booth() {
    await using t = ticket(events)
    try {
      yield t.read()
    } finally {
      yield 'pause'
    }
  }
  const cursor = booth()
  {
    await using owned = cursor
    expect((await owned.next()).value).toBe('ticket')
  }
  expect(events).toEqual([])
  await cursor.return()
  expect(events).toEqual(['close ticket'])
})

it('distinguishes a published failure from a pending return when disposal throws', async () => {
  const broken = {
    async [Symbol.asyncDispose]() {
      throw 'jam'
    },
  }
  async function* publish() {
    await using _t = broken
    return yield* left('offline')
  }
  async function* pending() {
    await using _t = broken
    yield* right(undefined)
    return left('offline')
  }
  expect(await scoped(publish)).toEqual(
    left(suppressed('offline', [rejected('jam')])),
  )
  // @ts-expect-error untyped callers can still lose a pending return
  expect(await scoped(pending)).toEqual(left(rejected('jam')))
  expect(await either(publish)).toEqual(
    left(rejected(suppressed('offline', [rejected('jam')]))),
  )
  // @ts-expect-error the refusal must be delegated
  expect(await Promise.resolve(either(pending))).toEqual(left(rejected('jam')))
})

it('two registrations of one disposable really do close it twice', async () => {
  const events: string[] = []
  const result = await scoped(async function* (s) {
    await using t = yield* s.acquire(resource(() => ticket(events)))
    return t.read()
  })
  expect(result).toEqual(right('ticket'))
  expect(events).toEqual(['close ticket', 'close ticket'])
})

// Characterization probes for decisions in docs/architecture.md. Change the
// expectations deliberately when a runner starts enforcing the stronger law.
it('a raw generator return is data to its delegator, even when it is a Left', () => {
  function* lookup() {
    yield* right(undefined)
    return left('missing')
  }
  // @ts-expect-error reject the helper before its two interpretations diverge
  expect(either(lookup)).toEqual(left('missing'))
  const delegated = either(function* () {
    const value = yield* lookup()
    return value._tag
  })
  expectTypeOf(delegated).toEqualTypeOf<Either<Rejected, 'Left'>>()
  expect(delegated).toEqual(right('Left'))
})

it('bare yield publishes an item, yield* can consume it without publishing anything', () => {
  const values = collect(function* () {
    yield right(42)
  })
  const steps = collect(function* () {
    yield* right(42)
  })
  expect(values.values).toEqual([42])
  expect(steps.values).toEqual([])
})

it('a native stack moves disposers but cannot propagate their returned Left', async () => {
  const events: string[] = []
  const result = await scoped(async function* (s) {
    await using stage = new AsyncDisposableStack()
    // @ts-expect-error native disposal has no channel for a returned failure
    stage.defer(() => {
      events.push('flush')
      return left('jam')
    })
    yield* s.acquire(() => stage.move())
    return 42
  })
  expectTypeOf(result).toEqualTypeOf<Exit<never, number>>()
  expect(events).toEqual(['flush'])
  expect(result).toEqual(right(42))
  const typed = await scoped(async function* (s) {
    return yield* s.acquire(() => 42, { release: () => left('jam') })
  })
  expectTypeOf(typed).toEqualTypeOf<Exit<never, 42, unknown, unknown, 'jam'>>()
  expect(typed).toEqual(left('jam'))
})

it('rejects unowned resource delegation before opening and unwinds either generator', async () => {
  const events: string[] = []
  const lease = resource(() => {
    events.push('open')
    return new DisposableStack()
  })
  // @ts-expect-error A synchronous resource builder needs an owner.
  const sync = either(function* () {
    try {
      return yield* lease
    } finally {
      events.push('sync')
    }
  })
  // @ts-expect-error An async delegation needs an owner too.
  const asyncResult = either(async function* () {
    try {
      return yield* lease
    } finally {
      events.push('async')
    }
  })
  for (const result of [sync, await Promise.resolve(asyncResult)]) {
    expect(result).toEqual(left(rejected(expect.any(TypeError))))
  }
  expect(events).toEqual(['sync', 'async'])
})
