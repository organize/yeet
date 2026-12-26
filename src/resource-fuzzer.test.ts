import { describe, expect, it } from 'vitest'

import { rejected, type ScopeSignal } from './async.ts'
import { scoped } from './combinators.ts'
import { type Either, left, right } from './either.ts'
import { acquire } from './index.ts'
import { mulberry32 } from './random.ts'
import { resource } from './resource.ts'

type Terminal = 'none' | 'left' | 'reject' | 'abort'
type Body = 'right' | 'left' | 'throw'

type Scenario = {
  readonly seed: number
  readonly count: number
  readonly terminal: Terminal
  readonly terminalIndex: number
  readonly body: Body
  readonly nested: boolean
  readonly cleanupFails: readonly boolean[]
  readonly domainError: {
    readonly _tag: 'AcquireFailed'
    readonly index: number
  }
  readonly factoryError: Error
  readonly bodyError: Error
  readonly abortReason: { readonly _tag: 'FuzzAbort'; readonly seed: number }
  readonly cleanupErrors: readonly Error[]
}

describe('acquire lifecycle fuzzer', () => {
  it.each([0, 1, 2])(
    'joins every disposer when aborted during release %i',
    async (boundary) => {
      const controller = new AbortController()
      const entered = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const events: number[] = []
      const outcome = scoped(controller.signal, async function* () {
        for (let id = 0; id < 3; id++) {
          yield* acquire(
            () => right(id),
            async (resource) => {
              if (resource === boundary) {
                entered.resolve()
                await resume.promise
              }
              events.push(resource)
            },
          )
        }
        return 42
      })
      await entered.promise
      try {
        controller.abort('during cleanup')
        expect(events).toEqual([2, 1, 0].filter((id) => id > boundary))
      } finally {
        resume.resolve()
      }
      await outcome
      expect(events).toEqual([2, 1, 0])
    },
  )

  it.each(['direct', 'composed'] as const)(
    'fuzzes %s acquisition, abort, nesting, and cleanup precedence',
    async (path) => {
      for (let seed = 0; seed < 128; seed++) {
        try {
          await runScenario(makeScenario(seed), path)
        } catch (cause) {
          throw new Error(`resource lifecycle seed ${seed}`, { cause })
        }
      }
    },
  )
})

async function runScenario(
  scenario: Scenario,
  path: 'direct' | 'composed',
): Promise<void> {
  const controller = new AbortController()
  const events: string[] = []
  const expectedAcquired = acquiredIndices(scenario)
  const outcome = await scoped(controller.signal, async function* (signal) {
    const values: number[] = []
    for (let index = 0; index < scenario.count; index++) {
      const open = async (received: ScopeSignal) => {
        expect(received).toBe(signal)
        await microtasks((scenario.seed + index) % 3)
        if (index === scenario.terminalIndex) {
          if (scenario.terminal === 'left') return left(scenario.domainError)
          if (scenario.terminal === 'reject') throw scenario.factoryError
          if (scenario.terminal === 'abort') {
            controller.abort(scenario.abortReason)
            await Promise.resolve()
          }
        }
        return right({ index })
      }
      const close = ({ index }: { index: number }) => {
        events.push(`dispose parent:${index}`)
        if (scenario.cleanupFails[index]) throw scenario.cleanupErrors[index]
      }
      const handle =
        path === 'direct'
          ? yield* acquire(open, close)
          : yield* resource(function* () {
              return yield* resource(open, close)
            })
      events.push(`use parent:${handle.index}`)
      values.push(handle.index)
    }

    if (scenario.nested) {
      yield* signal.fork(
        async (childSignal) =>
          await scoped(childSignal, async function* () {
            const child = yield* acquire(
              () => right({ index: scenario.seed }),
              ({ index }) => {
                events.push(`dispose child:${index}`)
              },
            )
            events.push(`use child:${child.index}`)
            return child.index
          }),
      )
    }

    if (scenario.body === 'left')
      return yield* left({ _tag: 'BodyFailed' as const, seed: scenario.seed })
    if (scenario.body === 'throw') throw scenario.bodyError
    return values
  })
  const cleanupErrors = expectedAcquired
    .filter((index) => scenario.cleanupFails[index])
    .map((index) => scenario.cleanupErrors[index] as Error)
  const expectedDisposals = [
    ...(scenario.nested && scenario.terminal === 'none'
      ? [`dispose child:${scenario.seed}`]
      : []),
    ...expectedAcquired.toReversed().map((index) => `dispose parent:${index}`),
  ]
  expect(events.filter((event) => event.startsWith('dispose'))).toEqual(
    expectedDisposals,
  )
  expect(new Set(expectedDisposals).size).toBe(expectedDisposals.length)

  const primary = primaryError(scenario)
  if (primary !== undefined) {
    expectLeftOutcome(
      outcome,
      cleanupErrors.length === 0
        ? primary
        : {
            _tag: 'Suppressed',
            error: primary,
            suppressed: cleanupErrors.map((cause) => ({
              cause: rejected(cause),
            })),
          },
    )
    return
  }

  if (cleanupErrors.length > 0) {
    const failures = cleanupErrors.map((cause) => ({ cause: rejected(cause) }))
    expectLeftOutcome(outcome, { _tag: 'CleanupFailed', failures })
    return
  }

  expect(outcome._tag).toBe('Right')
  if (outcome._tag === 'Right') expect(outcome.value).toEqual(expectedAcquired)
}

function expectLeftOutcome(
  outcome: Either<unknown, unknown>,
  error: unknown,
): void {
  expect(outcome._tag).toBe('Left')
  if (outcome._tag === 'Left') expect(outcome.error).toEqual(error)
}

function primaryError(scenario: Scenario): unknown {
  if (scenario.terminal === 'abort') {
    return { _tag: 'Aborted', reason: scenario.abortReason }
  }
  if (scenario.terminal === 'left') return scenario.domainError
  if (scenario.terminal === 'reject') return rejected(scenario.factoryError)
  if (scenario.body === 'throw') return rejected(scenario.bodyError)
  if (scenario.body === 'left') {
    return { _tag: 'BodyFailed', seed: scenario.seed }
  }
  return undefined
}

function acquiredIndices(scenario: Scenario): number[] {
  const end =
    scenario.terminal === 'none'
      ? scenario.count
      : scenario.terminal === 'abort'
        ? scenario.terminalIndex + 1
        : scenario.terminalIndex
  return Array.from({ length: end }, (_, index) => index)
}

function makeScenario(seed: number): Scenario {
  const random = mulberry32(seed + 1)
  const count = 1 + Math.floor(random() * 4)
  const terminal = pick<Terminal>(random, ['none', 'left', 'reject', 'abort'])
  const terminalIndex = Math.floor(random() * count)
  const cleanupFails = Array.from({ length: count }, () => random() < 0.45)

  return {
    seed,
    count,
    terminal,
    terminalIndex,
    body: pick<Body>(random, ['right', 'left', 'throw']),
    nested: random() < 0.5,
    cleanupFails,
    domainError: { _tag: 'AcquireFailed', index: terminalIndex },
    factoryError: new Error(`factory:${seed}:${terminalIndex}`),
    bodyError: new Error(`body:${seed}`),
    abortReason: { _tag: 'FuzzAbort', seed },
    cleanupErrors: Array.from(
      { length: count },
      (_, index) => new Error(`cleanup:${seed}:${index}`),
    ),
  }
}

function pick<T>(random: () => number, values: readonly T[]): T {
  return values[Math.floor(random() * values.length)] as T
}

async function microtasks(count: number): Promise<void> {
  for (let index = 0; index < count; index++) await Promise.resolve()
}
