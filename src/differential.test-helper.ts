import { isDeepStrictEqual } from 'node:util'

import { left, right, type Either } from './either.ts'
import {
  schedule,
  type Scenario,
  type Schedule,
  type ScheduleError,
} from './testing.ts'
import { assertTraceLifetimes } from './trace-invariants.test-helper.ts'

type Observations = Record<string, unknown>
type Difference<T> =
  | ScheduleError
  | { _tag: `Changed:${string}`; index?: number; actual: T }

// Used as a checkSchedules invariant. The reference owns exploration. Every
// candidate, including each shrink and contrast, must replay that exact path.
// Return plain records in priority order, with arrays for ordered events.
export async function compare<T extends Observations>(
  expected: Observations,
  replay: Schedule,
  candidate: Scenario<T>,
  trace = false,
): Promise<Either<Difference<T>, void>> {
  const run = await schedule(candidate, {
    replay,
    trace,
    // Leave room to diagnose an extra decision as replay drift.
    limit: Math.max(256, replay.decisions.length + 1),
  })
  if (run._tag === 'Left') return run
  if (run.value.snapshot) assertTraceLifetimes(run.value.snapshot)
  const actual = run.value.outcome
  for (const key of new Set([
    ...Object.keys(expected),
    ...Object.keys(actual),
  ])) {
    const a = expected[key]
    const b = actual[key]
    if (
      Object.hasOwn(expected, key) === Object.hasOwn(actual, key) &&
      isDeepStrictEqual(a, b)
    )
      continue
    // Keep the field stable while shrinking. Removing a worker or retry
    // can move the same missing event earlier in the log.
    const _tag = `Changed:${key}` as const
    if (Array.isArray(a) && Array.isArray(b)) {
      for (let index = 0; index < Math.max(a.length, b.length); index++) {
        if (
          Object.hasOwn(a, index) !== Object.hasOwn(b, index) ||
          !isDeepStrictEqual(a[index], b[index])
        )
          return left({ _tag, index, actual })
      }
    }
    return left({ _tag, actual })
  }
  return right(undefined)
}
