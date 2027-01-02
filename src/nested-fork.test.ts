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
    const jobs = owner.forkEach([1], { concurrency: 1 }, (_, s) => print(s))
    expectTypeOf(jobs).toEqualTypeOf<
      ForkEachIterator<number, never, 'printed', 'Jam'>
    >()
    for await (const { result } of jobs) {
      expect(result).toMatchObject({ error: { _tag: 'CleanupFailed' } })
    }
    const child = yield* spawn(task)
    return yield* child.join()
  })
  expectTypeOf(result).toEqualTypeOf<Exit<never, 'printed', 'Jam'>>()
  expect(result).toEqual(
    left({ _tag: 'CleanupFailed', failures: [{ cause: 'Jam' }] }),
  )
})

it('keeps a promise inside a successful task as data and an async helper handle unread', async () => {
  const start = async (s: ScopeSignal) => s.fork(() => right(42))
  expectTypeOf(start).not.toMatchTypeOf<ScopeTask<never, 42>>()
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

// The first await must see the exit promise. Even a single extra turn
// before joining the nested handle changes the winner near the crossover.
it('matches explicit join turn for turn on both sides of a race', async () => {
  async function race(direct: boolean, group: boolean, delay: number) {
    let ticks = 0
    let running = true
    function tick() {
      if (running && ++ticks < 100) queueMicrotask(tick)
    }
    queueMicrotask(tick)
    const result = await scoped((s) =>
      s.forkRace([
        (child) => {
          const job = group
            ? child.forkFirst([() => right('nested')])
            : child.fork(() => right('nested'))
          return direct ? job : job.join()
        },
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
    for (let delay = 0; delay <= 12; delay++) {
      const explicit = await race(false, group, delay)
      expect(explicit.ticks).toBeLessThan(100)
      expect(await race(true, group, delay)).toEqual(explicit)
      winners.push(explicit.result)
    }
    expect(winners).toContainEqual(right('nested'))
    expect(winners).toContainEqual(right('sibling'))
  }
})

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
it('delivers a defect or a refused fare with failing cleanup exactly once across both joins', async () => {
  const stop = aborted('stop')
  const gone = left(stop)
  const interrupted = left(suppressed(stop, [rejected('Jam')]))
  const refused = left(suppressed('Refused', ['Jam']))
  const defect = left(rejected('Jam'))

  async function run(direct: boolean, delay: number, throws: boolean) {
    const controller = new AbortController()
    const result = scoped(controller.signal, (owner) =>
      owner.forkAll([
        (child) => {
          const job = throws
            ? child.fork(() => {
                throw 'Jam'
              })
            : child.fork(async function* () {
                yield* acquire(() => 'printer', { release: () => left('Jam') })
                return yield* left('Refused')
              })
          return direct ? job : job.join()
        },
      ]),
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
    for (let delay = 0; delay <= 32; delay++) {
      const explicit = await run(false, delay, throws)
      expect(allowed).toContainEqual(explicit)
      expect(await run(true, delay, throws)).toEqual(explicit)
      seen.push(explicit)
    }
    for (const outcome of allowed) expect(seen).toContainEqual(outcome)
  }
})
