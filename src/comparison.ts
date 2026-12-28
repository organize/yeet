import { isDeepStrictEqual } from 'node:util'

import type { ScheduleError } from './schedule.ts'

import { left, right, type Either } from './either.ts'

export type Observations = Record<string, unknown>

/** A candidate that could not replay, or its first changed observation. */
export type Difference<T> =
  | ScheduleError
  | {
      readonly _tag: `Changed:${string}`
      readonly index?: number
      readonly actual: T
    }

export function compareObservations<T extends Observations>(
  expected: Observations,
  actual: T,
): Either<Difference<T>, void> {
  for (const key of Object.keys(expected)) {
    if (!Object.prototype.propertyIsEnumerable.call(actual, key))
      return left({ _tag: `Changed:${key}`, actual })
    const a = expected[key]
    const b = actual[key]
    if (Object.is(a, b) || isDeepStrictEqual(a, b)) continue
    // Keep the field stable while shrinking. Removing a worker or retry
    // can move the same missing event earlier in the log.
    const _tag = `Changed:${key}` as const
    if (Array.isArray(a) && Array.isArray(b)) {
      for (let index = 0; index < Math.max(a.length, b.length); index++) {
        if (
          index >= a.length ||
          index >= b.length ||
          Object.hasOwn(a, index) !== Object.hasOwn(b, index) ||
          !isDeepStrictEqual(a[index], b[index])
        )
          return left({ _tag, index, actual })
      }
    }
    return left({ _tag, actual })
  }
  for (const key of Object.keys(actual))
    if (!Object.prototype.propertyIsEnumerable.call(expected, key))
      return left({ _tag: `Changed:${key}`, actual })
  return right(undefined)
}
