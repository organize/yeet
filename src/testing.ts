import { toRejectedLeft } from './async.ts'
import { isEither, left, right, type Either, type InferE } from './either.ts'
import {
  runSchedule,
  type Decision,
  type Run,
  type Scenario,
  type Schedule,
  type ScheduleError,
  type ScheduleOptions,
} from './schedule.ts'

export type {
  Controls,
  Decision,
  Gate,
  Run,
  Scenario,
  Schedule,
  ScheduleError,
  ScheduleOptions,
} from './schedule.ts'

/** Run once, choosing the first enabled gate unless replaying a saved schedule. */
export async function schedule<T>(
  scenario: Scenario<T>,
  options: ScheduleOptions = {},
): Promise<Either<ScheduleError, Run<T>>> {
  return runSchedule(scenario, options)
}

export type Violation<E, T> = {
  readonly _tag: 'Violation'
  readonly error: E
  readonly outcome: T
  readonly replay: Schedule
  readonly runs: number
}

export type CheckOptions = {
  /** Maximum complete runs. Defaults to 1,000. */
  readonly maxRuns?: number
  /** Maximum gate decisions per run. Defaults to 256. */
  readonly limit?: number
}

export type CheckError<E, T> =
  | ScheduleError
  | Violation<E, T>
  | { readonly _tag: 'Limit'; readonly runs: number }

// Depth-first search needs only the last path. Revalidate the whole prefix
// on each fresh run so drift cannot silently skip a branch.
function nextPrefix(decisions: readonly Decision[]) {
  for (let i = decisions.length - 1; i >= 0; i--) {
    const { enabled, selected } = decisions[i]!
    const next = enabled[enabled.indexOf(selected) + 1]
    if (next !== undefined)
      return [...decisions.slice(0, i), { enabled, selected: next }]
  }
  return undefined
}

/** Check every explicit gate order. Only an exhausted search succeeds.
 * A scenario's Left is data. A check's Left reports a replayable violation. */
export async function checkSchedules<T, C extends Either<unknown, unknown>>(
  scenario: Scenario<T>,
  check: (outcome: T, schedule: Schedule) => C | PromiseLike<C>,
  { maxRuns = 1000, limit = 256 }: CheckOptions = {},
): Promise<Either<CheckError<InferE<C>, T>, { readonly runs: number }>> {
  if (!Number.isSafeInteger(maxRuns) || maxRuns < 1)
    return toRejectedLeft(
      new RangeError('maxRuns must be a positive safe integer'),
    )
  let runs = 0
  let prefix: readonly Decision[] | undefined
  try {
    do {
      if (runs === maxRuns) return left({ _tag: 'Limit', runs })
      const run = await runSchedule(scenario, { limit }, undefined, prefix)
      if (run._tag === 'Left') return run
      runs++
      const { outcome, decisions } = run.value
      prefix = nextPrefix(decisions)
      const replay = { decisions }
      const verdict = await check(outcome, replay)
      if (!isEither(verdict))
        return toRejectedLeft(
          new TypeError('Expected the invariant to return an Either'),
        )
      if (verdict._tag === 'Left')
        return left({
          _tag: 'Violation',
          error: verdict.error as InferE<C>,
          outcome,
          replay,
          runs,
        })
    } while (prefix)
    return right({ runs })
  } catch (cause) {
    return toRejectedLeft(cause)
  }
}
