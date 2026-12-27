import { expect, expectTypeOf, it } from 'vitest'

import { untilAborted } from '../examples/until-aborted.mts'
import {
  aborted,
  acquire,
  cleanupFailed,
  left,
  resource,
  right,
  scoped,
  spawn,
  suppressed,
  type Exit,
  type InferE,
  type CleanupFailed,
  type Rejected,
  type Suppressed,
  type ScopeSignal,
} from './index.ts'
import { checkSchedules, type Controls } from './testing.ts'

const jam = { _tag: 'LockJammed', room: 13 } as const

function watch(events: string[]) {
  return async (signal: ScopeSignal) => {
    events.push('watch')
    await untilAborted(signal)
    events.push('join')
    return right(undefined)
  }
}

it('moves disposal to reception but leaves the monitor on the departing shift', async () => {
  const events: string[] = []
  const result = await scoped(async function* () {
    const reception = yield* acquire(() => new DisposableStack())
    const transfer = await scoped(async function* () {
      using desk = new DisposableStack()
      desk.defer(() => {
        events.push('close')
      })
      yield* spawn(watch(events))
      reception.use(desk.move())
    })
    yield* transfer
    events.push('use')
  })
  expectTypeOf(result).toEqualTypeOf<Exit<never, void>>()
  expect(result).toEqual(right(undefined))
  expect(events).toEqual(['watch', 'join', 'use', 'close'])
})

function shift(strategy: 'builder' | 'first') {
  return async ({ signal, abort, gate }: Controls) => {
    const events: string[] = []
    const opened = Promise.withResolvers<void>()
    const lease = resource(async function* () {
      const room = yield* acquire(() => 13, {
        async release() {
          await gate('lock')
          events.push('close')
          return left(jam)
        },
      })
      yield* spawn(watch(events))
      opened.resolve()
      await gate('handoff')
      return room
    })

    const stay = scoped(signal, async function* () {
      const room = yield* strategy === 'builder'
        ? lease
        : resource.first([lease])
      events.push('use')
      await gate('checkout')
      return room
    })
    await opened.promise
    await gate('shutdown')
    abort('stop')
    const result = await stay
    type Failure = InferE<typeof result>
    expectTypeOf<Extract<Failure, CleanupFailed>>().toEqualTypeOf<
      CleanupFailed<typeof jam | Rejected>
    >()
    expectTypeOf<
      Extract<Failure, Suppressed>['suppressed'][number]['cause']
    >().toEqualTypeOf<typeof jam | Rejected>()
    return { events, result }
  }
}

it.each(['builder', 'first'] as const)(
  'keeps the %s monitor until checkout and accounts for one failed lock',
  async (strategy) => {
    const report = await checkSchedules(
      shift(strategy),
      ({ events, result }, replay) => {
        const order = replay.decisions.map((d) => d.selected)
        const cancelled = order.indexOf('shutdown#1')
        const delivered = cancelled > order.indexOf('handoff#1')
        const completed = delivered && cancelled > order.indexOf('checkout#1')
        expect(events).toEqual(
          delivered
            ? ['watch', 'use', 'join', 'close']
            : ['watch', 'join', 'close'],
        )
        expect(result).toEqual(
          left(
            completed
              ? cleanupFailed([jam])
              : suppressed(aborted('stop'), [jam]),
          ),
        )
        return right(undefined)
      },
    )
    expect(report).toEqual(right({ runs: 4 }))
  },
)
