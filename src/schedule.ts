import { setImmediate } from 'node:timers/promises'

import { toRejectedLeft, type Rejected } from './async.ts'
import { bindClock, type Delay } from './clock.ts'
import { createTrace, formatTrace, type TraceSnapshot } from './diagnostics.ts'
import { left, right, type Either } from './either.ts'
import { copyObservations } from './schedule-data.ts'
import {
  ScheduleQueue,
  type Answers,
  type Selection,
} from './schedule-queue.ts'

/**
 * Create a named scheduling boundary.
 *
 * @param label - Name used to identify the decision during replay.
 *
 * @example
 * ```ts
 * await schedule(async ({ gate }) => gate("before commit"))
 * ```
 */
export type Gate = (label: string) => Promise<void>
export type Controls = {
  /**
   * Pause at a named point until the scheduler releases it.
   *
   * @param label - Stable name used during replay.
   *
   * @example
   * ```ts
   * await schedule(async ({ gate }) => Promise.all([gate("A"), gate("B")]))
   * ```
   */
  readonly gate: Gate
  /**
   * Read virtual time in milliseconds.
   *
   * @example
   * ```ts
   * await schedule(async ({ now, sleep }) => {
   *   const start = now()
   *   await sleep(20)
   *   return now() - start
   * })
   * ```
   */
  readonly now: () => number
  /**
   * Wait in virtual time. Aborting the optional signal ends the wait early.
   *
   * @param ms - Virtual delay in milliseconds or a `Temporal.Duration`.
   * @param signal - Optional cancellation source.
   *
   * @example
   * ```ts
   * await schedule(async ({ sleep, signal }) => sleep(50, signal))
   * ```
   */
  readonly sleep: (ms: Delay, signal?: AbortSignal) => Promise<void>
  readonly choose: {
    /**
     * Expose alternatives to the scheduler. The first is the default. When every
     * choice is a live outcome you can delegate directly with `yield*`.
     *
     * @param values - One or more candidates in stable replay order.
     *
     * @example
     * ```ts
     * await schedule(async ({ choose }) => await choose("hit", "miss"))
     * ```
     */
    <const V extends readonly [unknown, ...unknown[]]>(
      ...values: V
    ): Selection<V[number]>
    /**
     * Give each read a stable site and each possible answer a name. Reads
     * waiting together are answered in site order. Repeated reads at a site
     * get fresh decisions, numbered in request order.
     *
     * @param site - Stable identity of the dependency being read.
     * @param answers - A nonempty record of answers. The first enumerable
     * string key is the default. Keep its meaning stable across replays.
     *
     * @example
     * ```ts
     * await schedule(async ({ choose }) =>
     *   choose.at("east", { ready: right(1), jammed: left("Jam") }),
     * )
     * ```
     */
    at<const A extends object>(
      site: string,
      answers: Answers<A>,
    ): Selection<A[keyof A]>
  }
  readonly signal: AbortSignal
  /**
   * Cancel the scenario signal with a reason visible to linked scopes.
   *
   * @param reason - Cancellation reason.
   *
   * @example
   * ```ts
   * await schedule(async ({ signal, abort }) => {
   *   abort("shutdown")
   *   return signal.reason
   * })
   * ```
   */
  readonly abort: (reason: unknown) => void
}
export type Decision = {
  readonly enabled: readonly string[]
  readonly selected: string
}
export type Schedule = {
  readonly decisions: readonly Decision[]
  /** Non-default answer budget, recorded for strict replay of bounded searches. */
  readonly maxFaults?: number
}
type Stopped<Tag extends string> = {
  readonly _tag: Tag
  readonly index: number
  readonly expected: Decision | undefined
  readonly enabled: readonly string[]
}
export type ScheduleError =
  | Rejected
  | Stopped<'Diverged'>
  | Stopped<'Blocked'>
  | Stopped<'Limit'>
export type Run<T> = Schedule & {
  readonly outcome: T
  readonly snapshot?: TraceSnapshot
  readonly timeline: string
}
/**
 * Create a fresh run for each set of scheduler decisions. Keep mutable state
 * inside the scenario so replay starts from the same conditions.
 *
 * @param controls - Scheduling points, virtual clock and cancellation signal.
 * @typeParam T - Value the invariant will inspect.
 *
 * @example
 * ```ts
 * await schedule(async ({ sleep, now }) => {
 *   await sleep(5)
 *   return now()
 * })
 * ```
 */
export type Scenario<T> = (controls: Controls) => Promise<T>
export type Choose = (enabled: string[], index: number) => string

export type ScheduleOptions = {
  /** Require the same enabled alternatives and choices at every decision. */
  readonly replay?: Schedule
  /** Capture scoped operations and interleave decisions in the timeline. */
  readonly trace?: boolean
  /** Maximum decisions. Defaults to 256. */
  readonly limit?: number
}

export function sameEnabled(
  a: readonly string[],
  b: readonly string[],
): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

export async function runSchedule<T>(
  scenario: Scenario<T>,
  options: ScheduleOptions & {
    readonly maxFaults?: number | undefined
    readonly captureObservations?: boolean
  },
  choose?: Choose,
  prefix?: readonly Decision[],
): Promise<Either<ScheduleError, Run<T>>> {
  const parent = new AbortController()
  const maxFaults = options.replay?.maxFaults ?? options.maxFaults
  if (
    maxFaults !== undefined &&
    (!Number.isSafeInteger(maxFaults) || maxFaults < 0)
  )
    return toRejectedLeft(
      new RangeError('maxFaults must be a non-negative safe integer'),
    )
  const queue = new ScheduleQueue(maxFaults)
  bindClock(parent.signal, queue)
  let events = 0
  const trace = options.trace
    ? createTrace({
        signal: parent.signal,
        onEvent: () => {
          events++
        },
      })
    : undefined
  const offsets: number[] | undefined = trace ? [] : undefined
  const status = { finished: false, failed: false }
  const limit = options.limit ?? 256
  async function stop() {
    parent.abort('schedule stopped')
    queue.stop(limit)
    await setImmediate()
  }

  try {
    if (!Number.isSafeInteger(limit) || limit < 1)
      return toRejectedLeft(
        new RangeError('limit must be a positive safe integer'),
      )
    const replay = options.replay?.decisions
    if (options.replay !== undefined && !Array.isArray(replay))
      return toRejectedLeft(new TypeError('Expected replay decisions'))
    // A differential candidate consumes the reference path exactly or
    // returns a replay error. Only the reference needs a decision log.
    const reuse = options.captureObservations && !trace ? replay : undefined
    const recorded: Decision[] | undefined = reuse ? undefined : []
    const task = Promise.resolve(
      scenario({
        gate: queue.gate,
        now: () => queue.now,
        sleep: queue.sleep,
        choose: queue.choose,
        signal: trace?.signal ?? parent.signal,
        abort: (reason) => parent.abort(reason),
      }),
    )
    // Capture the observation as the program settles, before the next
    // scheduler turn can run callbacks that still hold the original log.
    let captured: Either<Rejected, T> | undefined
    // Observe rejections immediately, even when the scenario left gates pending.
    void task.then(
      (value) => {
        if (options.captureObservations) captured = copyObservations(value)
        status.finished = true
      },
      () => {
        status.finished = status.failed = true
      },
    )
    for (let index = 0; ; index++) {
      await setImmediate()
      if (status.failed) await task
      const { finished } = status
      const enabled = queue.enabled()
      const path = replay ?? prefix
      const expected = path?.[index]
      const required = index < (path?.length ?? 0)
      if (finished && !enabled.length && !required) break
      const selected = required
        ? expected?.selected
        : (choose?.(enabled, index) ?? enabled[0])
      const position = selected ? enabled.indexOf(selected) : -1
      const mismatch = required
        ? !expected ||
          !Array.isArray(expected.enabled) ||
          !sameEnabled(expected.enabled, enabled)
        : replay !== undefined
      if (finished || mismatch || !selected || position < 0 || index >= limit) {
        await stop()
        return left({
          _tag:
            index >= limit
              ? 'Limit'
              : !finished && !enabled.length && !mismatch
                ? 'Blocked'
                : 'Diverged',
          index,
          expected,
          enabled,
        })
      }
      offsets?.push(events)
      recorded?.push({ enabled, selected })
      queue.release(selected, position)
    }
    if (captured?._tag === 'Left') return captured
    const outcome = captured ? captured.value : await task
    const decisions = recorded ?? reuse!
    const path =
      maxFaults === undefined ? { decisions } : { decisions, maxFaults }
    if (!trace || !offsets) return right({ outcome, ...path, timeline: '' })
    const snapshot = trace.snapshot()
    const lines = formatTrace(snapshot).split('\n')
    // Offsets refer to the unmodified event list, including simultaneous events.
    for (let i = decisions.length - 1; i >= 0; i--) {
      const { enabled, selected } = decisions[i]!
      lines.splice(
        offsets[i]!,
        0,
        `choose ${selected} from [${enabled.join(', ')}]`,
      )
    }
    return right({ outcome, ...path, snapshot, timeline: lines.join('\n') })
  } catch (cause) {
    await stop()
    return toRejectedLeft(cause)
  }
}
