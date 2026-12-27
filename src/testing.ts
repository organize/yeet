import { toRejectedLeft } from './async.ts'
import {
  compareObservations,
  type Difference,
  type Observations,
} from './comparison.ts'
import { delegable, type DelegablePromise } from './delegable-promise.ts'
import { isEither, left, right, type Either, type InferE } from './either.ts'
import { mulberry32 } from './random.ts'
import { copyData } from './schedule-data.ts'
import {
  runSchedule,
  sameEnabled,
  type Controls,
  type Choose,
  type Decision,
  type Run,
  type Scenario,
  type Schedule,
  type ScheduleError,
  type ScheduleOptions,
} from './schedule.ts'

export type { Difference } from './comparison.ts'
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

type Saved<P> = Pick<Counterexample<unknown, unknown, P>, 'input' | 'replay'>
type ReplayOptions<P> = Omit<ScheduleOptions, 'replay'> & {
  readonly replay: Saved<P>
}
type Scheduled<T> = DelegablePromise<Either<ScheduleError, Run<T>>>

/**
 * Run one scenario with controlled decisions. Only operations using the
 * supplied controls participate in scheduling. Save the decisions to replay a run.
 *
 * @param scenario - Async operation receiving the scheduler controls.
 * @param options - Replay decisions, cap their number with `limit` or enable `trace`.
 *
 * @example
 * ```ts
 * const run = await schedule(async ({ gate }) => {
 *   await Promise.all([gate("read"), gate("write")])
 *   return "finished"
 * }, { trace: true })
 * ```
 */
export function schedule<T>(
  scenario: Scenario<T>,
  options?: ScheduleOptions,
): Scheduled<T>
/**
 * Replay a generated case with a fresh copy of the saved input and its decisions.
 *
 * @param scenario - Same scenario used to produce the counterexample.
 * @param options - Pass the saved counterexample as `replay`.
 *
 * @example
 * ```ts
 * const saved = { input: 2, replay: { decisions: [] } }
 * const run = await schedule(async (_, n: number) => n * 2, { replay: saved })
 * ```
 */
export function schedule<P, T>(
  scenario: (controls: Controls, input: P) => Promise<T>,
  options: ReplayOptions<P>,
): Scheduled<T>
export function schedule<P, T>(
  scenario: (controls: Controls, input: P) => Promise<T>,
  options: ScheduleOptions | ReplayOptions<P> = {},
): Scheduled<T> {
  return delegable(observeSchedule(scenario, options))
}

async function observeSchedule<P, T>(
  scenario: (controls: Controls, input: P) => Promise<T>,
  options: ScheduleOptions | ReplayOptions<P>,
): Promise<Either<ScheduleError, Run<T>>> {
  try {
    const saved = options.replay
    if (saved && 'replay' in saved) {
      const input = copyData(saved.input)
      if (input._tag === 'Left') return input
      return runSchedule(async (controls) => scenario(controls, input.value), {
        ...options,
        replay: saved.replay,
        limit: options.limit ?? Math.max(256, saved.replay.decisions.length),
      })
    }
    return runSchedule(scenario as Scenario<T>, options as ScheduleOptions)
  } catch (cause) {
    return toRejectedLeft(cause)
  }
}

type Sample<T, P> = {
  readonly input: P
  readonly outcome: T
  readonly replay: Schedule
}

export type Counterexample<E, T, P = undefined> = Sample<T, P> & {
  readonly error: E
}

type Contrast<T, P> = {
  readonly runs: number
  readonly limitReached: boolean
  /** First passing run and the zero-based decision where it branched. */
  readonly passing?: Sample<T, P> & { readonly index: number }
  /** A stopped comparison leaves the original violation intact. */
  readonly stopped?: ScheduleError
}

export type Violation<E, T, P = undefined> = Counterexample<E, T, P> & {
  readonly _tag: 'Violation'
  readonly runs: number
  readonly seed?: number
  /** Present when shrinking was requested. */
  readonly original?: Counterexample<E, T, P>
  readonly shrinkRuns?: number
  readonly shrinkLimitReached?: boolean
  /** Present when maxContrasts is positive. Pass contrast.passing to schedule as replay. */
  readonly contrast?: Contrast<T, P>
}

export type CheckOptions = {
  /** Cap non-default choose answers per run. Defaults to independent choices. */
  readonly maxFaults?: number
  /** Maximum complete runs. Defaults to 1,000. */
  readonly maxRuns?: number
  /** Maximum decisions per run. Defaults to 256. */
  readonly limit?: number
  /** Sample choices reproducibly instead of exhausting the schedule tree. */
  readonly seed?: number
  /** Minimize non-default choices after the first violation. */
  readonly shrink?: boolean
  /** Bound additional shrink trials, including cyclic inputs. Defaults to 256. */
  readonly maxShrinks?: number
  /** Try this many alternative decisions after shrinking to find a passing run. Defaults to zero. */
  readonly maxContrasts?: number
}

export type GeneratedOptions<P> = CheckOptions & {
  readonly seed: number
  /**
   * Draw one input for a seeded run. Use the supplied random source so the
   * same seed produces the same stream of inputs. Use plain data. Yeet
   * copies each input for the scenario, invariant, shrinker and replay.
   * Live handles, accessors and custom classes produce `Rejected`.
   *
   * @param random - Seeded draw in the interval from zero inclusive to one exclusive.
   *
   * @example
   * ```ts
   * await checkSchedules(async (_, n: number) => n, n => right(n), {
   *   seed: 1, generate: random => Math.floor(random() * 10),
   * })
   * ```
   */
  readonly generate: (random: () => number) => P
  /**
   * Offer simpler inputs for the failing invariant. Yield candidates lazily
   * so shrinking can stop at the configured budget.
   *
   * @param input - A separate copy of the current failing input.
   *
   * @example
   * ```ts
   * await checkSchedules(async (_, n: number) => n, n => ensure(n < 2, () => "Large"), {
   *   seed: 1, generate: () => 10, smaller: n => n > 0 ? [n - 1] : [],
   * })
   * ```
   */
  readonly smaller?: (input: P) => Iterable<P>
}

export type CheckError<E, T, P = undefined> =
  | ScheduleError
  | Violation<E, T, P>
  | { readonly _tag: 'Limit'; readonly runs: number }

// Each path has one parent: undo its last non-default decision. Only
// branch in the parent's default suffix, including branches discovered
// there for the first time. No visited set or duplicate runs are needed.
type Branch = { path: Decision[]; start: number; fork?: Decision }

function frontier() {
  let current: Branch[] = []
  let pending: Branch[] = []
  let path: Decision[] = []
  let index = 0
  let alternative = 1

  return (decisions: readonly Decision[], prefix: Decision[] = []) => {
    // Drop forced tails. Strict replay already verified the prefix. Both
    // suffixes pick the first option, so if their enabled sets agree, the
    // only difference is the fork. Save just that change until expansion.
    const start = prefix.length
    let end = decisions.length
    while (end > start && decisions[end - 1]!.enabled.length === 1) end--
    if (end > start) {
      let shared = path.length === end
      for (let i = start; i < end; i++) {
        const previous = path[i]
        const decision = decisions[i]!
        if (previous && sameEnabled(previous.enabled, decision.enabled)) {
          if (!shared) prefix.push(previous)
        } else {
          if (shared) {
            for (let j = start; j < i; j++) prefix.push(path[j]!)
            shared = false
          }
          prefix.push(decision)
        }
      }
      pending.push(
        shared
          ? { path, start, fork: prefix[start - 1]! }
          : { path: prefix, start },
      )
    }

    for (;;) {
      while (index < path.length) {
        const { enabled } = path[index]!
        if (alternative < enabled.length) {
          const next = path.slice(0, index + 1)
          next[index] = { enabled, selected: enabled[alternative++]! }
          return next
        }
        alternative = 1
        index++
      }
      if (!current.length) {
        if (!pending.length) return undefined
        current = pending.reverse()
        pending = []
      }
      const branch = current.pop()!
      index = branch.start
      path = branch.fork
        ? branch.path.with(index - 1, branch.fork)
        : branch.path
    }
  }
}

function sameInvariant(first: unknown, next: unknown) {
  if (Object.is(first, next)) return true
  return (
    typeof first === 'object' &&
    first !== null &&
    '_tag' in first &&
    typeof first._tag === 'string' &&
    typeof next === 'object' &&
    next !== null &&
    '_tag' in next &&
    first._tag === next._tag
  )
}

type Trial<E, T, P> = Either<
  ScheduleError,
  Counterexample<E, T, P> | Sample<T, P>
>
type Execute<E, T, P> = (
  input: P,
  choose?: Choose,
  prefix?: readonly Decision[],
) => Promise<Trial<E, T, P>>

// A smaller input can move a timer. Prefer the same timer occurrence,
// then save the actual new timestamp for strict replay. Keep the suffix
// distinct from a gate named "sleep timer".
function preference(name: string) {
  return name.replace(/ at [0-9]+ms$/, ' at')
}

function priorities(decisions: readonly Decision[]) {
  const ranks = new Map<string, number>()
  decisions.forEach(({ selected }, i) => ranks.set(preference(selected), i))
  return ranks
}

// Prefer the earliest saved occurrence still enabled. One ranking serves
// all trials, including each attempt to drop a block of preferences.
function follow(
  ranks: ReadonlyMap<string, number>,
  path?: readonly Decision[],
  omit = 0,
  count = 0,
): Choose {
  function rankOf(name: string) {
    const position = ranks.get(preference(name))
    return position === undefined ||
      (position >= omit && position < omit + count)
      ? Infinity
      : position
  }
  return (enabled, index) => {
    if (enabled.length === 1) return enabled[0]!
    // A gate may be enabled long before it wins. Keep a default decision
    // at an unchanged boundary instead of promoting that later winner.
    const step = path?.[index]
    if (step && sameEnabled(step.enabled, enabled)) {
      return rankOf(step.selected) === Infinity ? enabled[0]! : step.selected
    }
    let best = enabled[0]!
    let rank = Infinity
    for (const name of enabled) {
      const position = rankOf(name)
      if (position < rank) {
        best = name
        rank = position
      }
    }
    return best
  }
}

// Delete preferences, never decisions. Each candidate rediscovers the gates
// enabled by that input, so it remains replayable even after a branch vanishes.
async function minimize<E, T, P>(
  failure: Violation<E, T, P>,
  execute: Execute<E, T, P>,
  budget: number,
  smaller?: (input: P) => Iterable<P>,
): Promise<Violation<E, T, P> | ScheduleError> {
  const { input, error, outcome, replay } = failure
  const original = { input, error, outcome, replay }
  let current = original
  let shrinkRuns = 0
  function* candidates(input: P) {
    const { decisions } = current.replay
    if (smaller) {
      const choose = follow(priorities(decisions))
      for (const value of smaller(input)) yield { value, choose }
    }
    const choices = priorities(
      decisions.filter((d) => d.selected !== d.enabled[0]),
    )
    // Two desks can switch rolls together even when changing either one
    // alone hides the race. Try whole blocks before individual preferences.
    for (let width = choices.size; width > 0; width = Math.ceil(width / 2)) {
      for (let i = 0; i < choices.size; i += width) {
        const start = Math.min(i, choices.size - width)
        yield {
          value: current.input,
          choose: follow(choices, decisions, start, width),
        }
      }
      if (width === 1) break
    }
  }
  search: for (;;) {
    let seed = current.input
    if (smaller) {
      const fresh = copyData(seed)
      if (fresh._tag === 'Left') return fresh.error
      seed = fresh.value
    }
    for (const candidate of candidates(seed)) {
      if (shrinkRuns === budget)
        return {
          ...failure,
          ...current,
          original,
          shrinkRuns,
          shrinkLimitReached: true,
        }
      shrinkRuns++
      const trial = await execute(candidate.value, candidate.choose)
      if (trial._tag === 'Left') {
        // Only a completed run can replace the known counterexample.
        if (trial.error._tag === 'Blocked' || trial.error._tag === 'Limit')
          continue
        return trial.error
      }
      if ('error' in trial.value && sameInvariant(error, trial.value.error)) {
        current = trial.value
        continue search
      }
    }
    return {
      ...failure,
      ...current,
      original,
      shrinkRuns,
      shrinkLimitReached: false,
    }
  }
}

// Keep the longest common prefix first. After the fork, the same choices
// may no longer exist (e.g. a different timer won). Record the real suffix.
async function contrast<E, T, P>(
  { input, replay: { decisions } }: Sample<T, P>,
  execute: Execute<E, T, P>,
  budget: number,
): Promise<Contrast<T, P>> {
  let runs = 0
  const choose = follow(priorities(decisions))
  for (let index = decisions.length - 1; index >= 0; index--) {
    const { enabled, selected } = decisions[index]!
    for (const other of enabled) {
      if (other === selected) continue
      if (runs === budget) return { runs, limitReached: true }
      runs++
      const path = [...decisions.slice(0, index), { enabled, selected: other }]
      try {
        const trial = await execute(input, choose, path)
        if (trial._tag === 'Left')
          return { runs, limitReached: false, stopped: trial.error }
        if (!('error' in trial.value))
          return {
            runs,
            limitReached: false,
            passing: { ...trial.value, index },
          }
      } catch (cause) {
        return {
          runs,
          limitReached: false,
          stopped: toRejectedLeft(cause).error,
        }
      }
    }
  }
  return { runs, limitReached: false }
}

type Verdict<C> = C | PromiseLike<C>
type Report<E, T, P = undefined> = DelegablePromise<
  Either<CheckError<E, T, P>, { readonly runs: number; readonly seed?: number }>
>

/**
 * Explore schedules with seeded inputs. A failed invariant produces a
 * replayable counterexample. Supply `smaller` to shrink the input too.
 *
 * @param scenario - Recreates the operation for each input and schedule.
 * @param check - Returns a Left when the outcome violates an invariant.
 * @param options - Seed, input generator, optional shrinker and run limits.
 *
 * @example
 * ```ts
 * const report = await checkSchedules(
 *   async ({ choose }, n: number) => n + await choose(0, 1),
 *   value => ensure(value >= 0, () => "Negative"),
 *   { seed: 13, generate: random => Math.floor(random() * 10) },
 * )
 * ```
 */
export function checkSchedules<P, T, C extends Either<unknown, unknown>>(
  scenario: (controls: Controls, input: P) => Promise<T>,
  check: (outcome: T, schedule: Schedule, input: P) => Verdict<C>,
  options: GeneratedOptions<P>,
): Report<InferE<C>, T, P>
/**
 * Explore alternative decisions until an invariant fails or the run ends.
 * Unseeded runs try the default order, then single changes, then pairs and so on.
 * A `Violation` carries the outcome, failed check and replay path. Set
 * `maxContrasts` to look for a passing alternative on the same input.
 *
 * @param scenario - Creates a fresh operation for each run.
 * @param check - Inspects the outcome and decisions. Return a Left to report a violation.
 * @param options - Bound runs and decisions, set a seed or configure shrinking.
 *
 * @example
 * ```ts
 * const report = await checkSchedules(
 *   async ({ choose }) => await choose(1, -1),
 *   n => ensure(n > 0, () => "NonPositive"),
 * ) // The second choice violates the check.
 * ```
 */
export function checkSchedules<T, C extends Either<unknown, unknown>>(
  scenario: Scenario<T>,
  check: (outcome: T, schedule: Schedule) => Verdict<C>,
  options?: CheckOptions,
): Report<InferE<C>, T>
export function checkSchedules<P, T, C extends Either<unknown, unknown>>(
  scenario: (controls: Controls, input: P) => Promise<T>,
  check: (outcome: T, schedule: Schedule, input: P) => Verdict<C>,
  options: CheckOptions & Partial<GeneratedOptions<P>> = {},
): Report<InferE<C>, T, P> {
  return delegable(explore(scenario, check, options))
}

async function explore<P, T, C extends Either<unknown, unknown>>(
  scenario: (controls: Controls, input: P) => Promise<T>,
  check: (outcome: T, schedule: Schedule, input: P) => Verdict<C>,
  options: CheckOptions & Partial<GeneratedOptions<P>> = {},
  captureObservations = false,
): Promise<Awaited<Report<InferE<C>, T, P>>> {
  const {
    maxRuns = 1000,
    maxFaults,
    limit = 256,
    seed,
    shrink = false,
    maxShrinks = 256,
    maxContrasts = 0,
    generate,
    smaller,
  } = options
  for (const [name, n] of Object.entries({ maxRuns, limit, maxShrinks }))
    if (!Number.isSafeInteger(n) || n < 1)
      return toRejectedLeft(
        new RangeError(`${name} must be a positive safe integer`),
      )
  if (!Number.isSafeInteger(maxContrasts) || maxContrasts < 0)
    return toRejectedLeft(
      new RangeError('maxContrasts must be a non-negative safe integer'),
    )
  if (
    (seed !== undefined && !Number.isSafeInteger(seed)) ||
    (generate && seed === undefined)
  )
    return toRejectedLeft(new RangeError('Expected an integer seed'))
  const random = seed === undefined ? undefined : mulberry32(seed)
  const pick: Choose | undefined = random
    ? (enabled) => enabled[Math.floor(random() * enabled.length)]!
    : undefined
  const nextPrefix = random ? undefined : frontier()
  let runs = 0
  let prefix: Decision[] | undefined
  const execute: Execute<InferE<C>, T, P> = async (source, choose, path) => {
    // Own the saved input even if a generator reuses its buffer, or an
    // iterator's finally block clears the candidate as soon as we accept it.
    let input = source
    let trial = source
    let checking = source
    if (
      typeof source === 'function' ||
      (source !== null && typeof source === 'object')
    ) {
      const saved = copyData(source)
      if (saved._tag === 'Left') return saved
      input = saved.value
      const program = copyData(input)
      if (program._tag === 'Left') return program
      trial = program.value
      const invariant = copyData(input)
      if (invariant._tag === 'Left') return invariant
      checking = invariant.value
    }
    const run = await runSchedule(
      async (c) => scenario(c, trial),
      { limit, maxFaults, captureObservations },
      choose,
      path,
    )
    if (run._tag === 'Left') return run
    const { outcome, decisions } = run.value
    const replay =
      maxFaults === undefined ? { decisions } : { decisions, maxFaults }
    const verdict = await check(outcome, replay, checking)
    if (!isEither(verdict))
      return toRejectedLeft(
        new TypeError('Expected the invariant to return an Either'),
      )
    return right(
      verdict._tag === 'Left'
        ? { input, error: verdict.error as InferE<C>, outcome, replay }
        : { input, outcome, replay },
    )
  }
  try {
    do {
      if (runs === maxRuns) return left({ _tag: 'Limit', runs })
      const input = generate && random ? generate(random) : (undefined as P)
      const trial = await execute(input, pick, prefix)
      if (trial._tag === 'Left') return trial
      runs++
      if ('error' in trial.value) {
        const failure: Violation<InferE<C>, T, P> = {
          _tag: 'Violation',
          ...trial.value,
          runs,
          ...(seed === undefined ? {} : { seed }),
        }
        const result = shrink
          ? await minimize(failure, execute, maxShrinks, smaller)
          : failure
        if (!maxContrasts || result._tag !== 'Violation') return left(result)
        return left({
          ...result,
          contrast: await contrast(result, execute, maxContrasts),
        })
      }
      prefix = nextPrefix?.(trial.value.replay.decisions, prefix)
    } while (random ? runs < maxRuns : prefix)
    return right(seed === undefined ? { runs } : { runs, seed })
  } catch (cause) {
    return toRejectedLeft(cause)
  }
}

/**
 * Compare two programs on independent copies of one generated input.
 * Each program returns a plain observation record, captured on settlement.
 *
 * @param before - Creates fresh reference state for each input and schedule.
 * @param after - Replays the reference decisions with its own input copy.
 * @param options - Supply a seed and generator, and optionally smaller inputs and search bounds.
 *
 * @example
 * ```ts
 * const report = await compareSchedules(
 *   async (_, input) => ({ number: ++input.next }),
 *   async (_, input) => ({ number: input.next }),
 *   { seed: 1, maxRuns: 1, generate: () => ({ next: 0 }) },
 * ) // Changed:number. The candidate still starts at zero.
 * ```
 */
export function compareSchedules<
  P,
  T extends Observations,
  U extends Observations,
>(
  before: (controls: Controls, input: P) => Promise<T>,
  after: (controls: Controls, input: P) => Promise<U>,
  options: GeneratedOptions<P>,
): Report<Difference<U>, T, P>
/**
 * Explore the reference and replay each path against a candidate.
 * Return plain records in priority order. Each record is copied when the
 * program settles. Project live handles to data before returning them.
 * A violation keeps the reference
 * outcome and either a replay error or the first changed field, its first
 * differing array index when applicable, and the candidate's actual record.
 *
 * @param before - Creates a fresh reference run.
 * @param after - Creates a fresh candidate run for the same decisions.
 * @param options - Bound exploration, shrink a failure or look for a passing neighbor.
 *
 * @example
 * ```ts
 * const report = await compareSchedules(
 *   async ({ choose }) => ({ copies: await choose(1, 2) }),
 *   async ({ choose }) => ({ copies: Math.min(1, await choose(1, 2)) }),
 * ) // Changed:copies on the second run.
 * ```
 */
export function compareSchedules<
  T extends Observations,
  U extends Observations,
>(
  before: Scenario<T>,
  after: Scenario<U>,
  options?: CheckOptions,
): Report<Difference<U>, T>
export function compareSchedules<
  P,
  T extends Observations,
  U extends Observations,
>(
  before: (controls: Controls, input: P) => Promise<T>,
  after: (controls: Controls, input: P) => Promise<U>,
  options: CheckOptions & Partial<GeneratedOptions<P>> = {},
): Report<Difference<U>, T, P> {
  return delegable(
    explore(
      before,
      async (expected, replay, input): Promise<Either<Difference<U>, void>> => {
        const run = await runSchedule(async (c) => after(c, input), {
          replay,
          captureObservations: true,
          // Allow one extra decision so a longer path reports divergence.
          limit: Math.max(256, replay.decisions.length + 1),
        })
        if (run._tag === 'Left') return run
        return compareObservations(expected, run.value.outcome)
      },
      options,
      true,
    ),
  )
}
