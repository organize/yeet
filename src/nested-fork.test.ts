import { expect, expectTypeOf, it } from 'vitest'

import {
  aborted,
  acquire,
  left,
  rejected,
  right,
  scoped,
  spawn,
  suppressed,
  type AllFailed,
  type Either,
  type Exit,
  type ExitError,
  type Fork,
  type ForkEachIterator,
  type ScopeSignal,
  type ScopeTask,
} from './index.ts'

it('keeps the ferry register failures in input order and the fare in its tuple slot', async () => {
  const quote = (s: ScopeSignal) =>
    s.forkFirst([() => left('Submerged'), () => right(700)])
  const result = await scoped((s) => s.forkAll([quote, () => right('stamped')]))
  expectTypeOf(result).toEqualTypeOf<
    Exit<
      AllFailed<[ExitError<'Submerged'>, ExitError<never>]>,
      [700, 'stamped']
    >
  >()
  expect(result).toEqual(right([700, 'stamped']))
})

it('preserves release-only refusals through extracted tasks, workers and spawn', async () => {
  const print = (s: ScopeSignal) =>
    s.fork(async function* () {
      yield* acquire(() => 'printer', { release: () => left('Jam') })
      return 'printed' as const
    })
  const task: ScopeTask<never, 'printed', 'Jam'> = print
  // @ts-expect-error A delegated printer can fail during release.
  const unsafe: ScopeTask<never, 'printed'> = print
  expect(unsafe).toBe(task)
  const result = await scoped(async function* (owner) {
    const jobs = owner.forkEach([1], { concurrency: 1 }, async (_, s) =>
      print(s),
    )
    expectTypeOf(jobs).toEqualTypeOf<
      ForkEachIterator<number, never, 'printed', 'Jam'>
    >()
    for await (const { result } of jobs) {
      expect(result).toMatchObject({ error: { _tag: 'CleanupFailed' } })
    }
    const child = yield* spawn(async (s) => print(s))
    return yield* child.join()
  })
  expectTypeOf(result).toEqualTypeOf<Exit<never, 'printed', 'Jam'>>()
  expect(result).toEqual(
    left({ _tag: 'CleanupFailed', failures: [{ cause: 'Jam' }] }),
  )
})

it('keeps a promise inside a successful task as data and an async helper handle unread', async () => {
  const start = async (s: ScopeSignal) => s.fork(() => right(42))
  expectTypeOf(start).toMatchTypeOf<ScopeTask<never, 42>>()
  const data = Promise.resolve(17)
  const result = await scoped((s) =>
    s.forkAll({
      value: (child) => child.fork(() => right(data)),
      helper: async (child) => right(await start(child)),
    }),
  )
  expectTypeOf(result).toEqualTypeOf<
    Exit<
      never,
      {
        value: Promise<number>
        helper: Fork<Exit<never, 42>>
      }
    >
  >()
  expect(result._tag).toBe('Right')
  if (result._tag === 'Right') {
    expect(result.value.value).toBe(data)
    expect(await result.value.helper.join()).toEqual(right(42))
  }
})

it('preserves the adoption turn even with a child observer already queued', async () => {
  async function run(direct: boolean, delay: number) {
    let turns = 0
    let running = true
    function tick() {
      if (running && ++turns < 50) queueMicrotask(tick)
    }
    const result = await scoped(async (s) => {
      const job = s.fork(() => right(1))
      // Start the clock between launch and return. With one await the
      // child settles before the driver sees the handle, but its observer
      // is still queued. Reusing that reaction would skip a turn.
      queueMicrotask(tick)
      for (let i = 0; i < delay; i++) await Promise.resolve()
      return direct ? job : job.join()
    })
    running = false
    expect(result).toEqual(right(1))
    expect(turns).toBeLessThan(50)
    return turns
  }
  for (const delay of [0, 1, 2, 3])
    expect(await run(true, delay)).toBe(await run(false, delay))
})

it('keeps a rejection during child settlement ahead of a two-turn sibling', async () => {
  async function race(delay: number) {
    let probes = 0
    const exit = new Proxy(right(1), {
      get(target, key, receiver) {
        // The task's first await succeeds. Resolving the child rejects.
        if (key === 'then' && ++probes === 2) throw 'Jam'
        return Reflect.get(target, key, receiver) as unknown
      },
    })
    const result = await scoped((s) =>
      s.forkRace([
        async (worker) => worker.fork(() => exit),
        async () => {
          for (let i = 0; i < delay; i++) await Promise.resolve()
          return right(2)
        },
      ]),
    )
    expect(probes).toBe(2)
    return result
  }
  // Awaiting the observer instead of the child would turn the second
  // race into another late cleanup failure.
  expect(await race(1)).toEqual(
    left({ _tag: 'CleanupFailed', failures: [{ cause: rejected('Jam') }] }),
  )
  expect(await race(2)).toEqual(left(rejected('Jam')))
})

it('leaves native promises and outcomes with their own then getter to await', async () => {
  // oxlint-disable-next-line unicorn/no-thenable -- native await skips this getter.
  const promise = Object.defineProperty(Promise.resolve(right(1)), 'then', {
    get() {
      throw new Error('native await bypasses this getter')
    },
  })
  let reads = 0
  // oxlint-disable-next-line unicorn/no-thenable -- ordinary await must read it once.
  const exit = Object.defineProperty(right(2), 'then', {
    get() {
      reads++
      throw 'Jam'
    },
  })
  expect(await scoped(async (s) => s.fork(() => promise))).toEqual(right(1))
  expect(await scoped(async (s) => s.fork(() => exit))).toEqual(
    left(rejected('Jam')),
  )
  expect(reads).toBe(1)
})

const modes = ['sync', 'async', 'settled'] as const

// Start immediately, cross an await first, or let the job settle before
// returning its handle. Compare each form with return job.join().
function returning<T extends Either<unknown, unknown>>(
  start: (s: ScopeSignal) => Fork<T>,
  mode: (typeof modes)[number],
  direct: boolean,
) {
  function deliver(job: Fork<T>) {
    return direct ? job : job.join()
  }
  if (mode === 'sync') return (s: ScopeSignal) => deliver(start(s))
  return async (s: ScopeSignal) => {
    if (mode === 'async') await Promise.resolve()
    const job = start(s)
    if (mode === 'settled') for (let i = 0; i < 16; i++) await Promise.resolve()
    return deliver(job)
  }
}

it.each(modes)(
  'matches explicit join turn for turn on both sides of a race (%s)',
  async (mode) => {
    async function race(direct: boolean, group: boolean, delay: number) {
      let ticks = 0
      let running = true
      function tick() {
        if (running && ++ticks < 100) queueMicrotask(tick)
      }
      queueMicrotask(tick)
      function start(child: ScopeSignal) {
        return group
          ? child.forkFirst([() => right('nested')])
          : child.fork(() => right('nested'))
      }
      const result = await scoped((s) =>
        s.forkRace([
          returning(start, mode, direct),
          async () => {
            for (let i = 0; i < delay; i++) await Promise.resolve()
            return right('sibling')
          },
        ]),
      )
      running = false
      return { ticks, result }
    }
    for (const group of [false, true]) {
      const winners = []
      for (let delay = 0; delay <= 26; delay++) {
        const explicit = await race(false, group, delay)
        expect(explicit.ticks).toBeLessThan(100)
        expect(await race(true, group, delay)).toEqual(explicit)
        winners.push(explicit.result)
      }
      expect(winners).toContainEqual(right('nested'))
      expect(winners).toContainEqual(right('sibling'))
    }
  },
)

it('counts each interrupted release once before the outer owner releases', async () => {
  const jam = left('Jam')
  async function run(direct: boolean, printers: string[]) {
    const stop = new AbortController()
    const closing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const events: string[] = []
    const result = scoped(stop.signal, async function* (owner) {
      yield* acquire(
        () => 'office',
        (name) => {
          events.push(name)
        },
      )
      return yield* owner.forkAll({
        printer: (child) => {
          const job = child.fork(async function* () {
            for (const id of printers)
              yield* acquire(() => id, {
                async release(name) {
                  closing.resolve()
                  await release.promise
                  events.push(name)
                  return jam
                },
              })
            return 17
          })
          return direct ? job : job.join()
        },
      })
    })
    await closing.promise
    stop.abort('gone')
    expect(events).toEqual([])
    release.resolve()
    return { result: await result, events }
  }
  for (const printers of [['east'], ['east', 'west']]) {
    const explicit = await run(false, printers)
    expect(explicit).toEqual({
      result: left({
        _tag: 'Suppressed',
        error: aborted('gone'),
        suppressed: printers.map(() => ({ cause: rejected('Jam') })),
      }),
      events: [...printers.toReversed(), 'office'],
    })
    expect(await run(true, printers)).toEqual(explicit)
  }
})

// Cancel on every turn from launch through release and group settlement.
// Cancellation can win before acquisition, during cleanup or after the exit.
it.each(modes)(
  'delivers each defect or failed release once across both joins (%s)',
  async (mode) => {
    const stop = aborted('stop')
    const gone = left(stop)
    const interrupted = left(suppressed(stop, [rejected('Jam')]))
    const refused = left(suppressed('Refused', ['Jam']))
    const defect = left(rejected('Jam'))

    async function run(direct: boolean, delay: number, throws: boolean) {
      const controller = new AbortController()
      function start(child: ScopeSignal) {
        return throws
          ? child.fork(() => {
              throw 'Jam'
            })
          : child.fork(async function* () {
              yield* acquire(() => 'printer', { release: () => left('Jam') })
              return yield* left('Refused')
            })
      }
      const result = scoped(controller.signal, (owner) =>
        owner.forkAll([returning(start, mode, direct)]),
      )
      expectTypeOf<Awaited<typeof result>>().toEqualTypeOf<
        Exit<'Refused', [never], 'Jam'>
      >()
      for (let turn = 0; turn < delay; turn++) await Promise.resolve()
      controller.abort('stop')
      return result
    }

    for (const throws of [false, true]) {
      const allowed = throws
        ? [interrupted, defect]
        : [gone, interrupted, refused]
      const seen = []
      for (let delay = 0; delay <= 40; delay++) {
        const explicit = await run(false, delay, throws)
        // An abort before the callback resumes prevents even a throwing
        // child from starting.
        if (mode === 'async' && delay === 0) expect(explicit).toEqual(gone)
        else expect(allowed).toContainEqual(explicit)
        expect(await run(true, delay, throws)).toEqual(explicit)
        seen.push(explicit)
      }
      for (const outcome of allowed) expect(seen).toContainEqual(outcome)
    }
  },
)

it('preserves independent children that return the very same rejection', async () => {
  const parent = new AbortController()
  const shared = left(rejected('same'))
  const task = scoped(parent.signal, async (owner) => {
    const first = owner.fork(() => shared)
    owner.fork(() => shared)
    await new Promise<void>((resolve) => setImmediate(resolve))
    return first
  })
  await Promise.resolve()
  parent.abort('gone')
  expect(await task).toEqual(
    left(suppressed(aborted('gone'), [shared.error, shared.error])),
  )
})
