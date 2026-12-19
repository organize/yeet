import { setImmediate } from 'node:timers/promises'

import { toRejectedLeft, type Rejected } from './async.ts'
import { bindClock } from './clock.ts'
import { createTrace, formatTrace, type TraceSnapshot } from './diagnostics.ts'
import { left, right, type Either } from './either.ts'
import { ScheduleQueue, type Selection } from './schedule-queue.ts'

export type Gate = (label: string) => Promise<void>
export type Controls = {
  readonly gate: Gate
  readonly now: () => number
  /** Wait in virtual milliseconds. An optional abort signal ends the wait early. */
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  /** The first value is the default. Delegate directly when every option is a live outcome. */
  readonly choose: <const V extends readonly [unknown, ...unknown[]]>(
    ...values: V
  ) => Selection<V[number]>
  readonly signal: AbortSignal
  readonly abort: (reason: unknown) => void
}
export type Decision = {
  readonly enabled: readonly string[]
  readonly selected: string
}
export type Schedule = { readonly decisions: readonly Decision[] }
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

export async function runSchedule<T>(
  scenario: Scenario<T>,
  options: ScheduleOptions,
  choose?: Choose,
  prefix?: readonly Decision[],
): Promise<Either<ScheduleError, Run<T>>> {
  const parent = new AbortController()
  const queue = new ScheduleQueue()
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
  const decisions: Decision[] = []
  const offsets: number[] = []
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
    // Observe rejections immediately, even when the scenario left gates pending.
    void task.then(
      () => {
        status.finished = true
      },
      () => {
        status.finished = status.failed = true
      },
    )
    for (;;) {
      await setImmediate()
      if (status.failed) await task
      const { finished } = status
      const index = decisions.length
      const enabled = queue.enabled()
      const path = replay ?? prefix
      const expected = path?.[index]
      const required = index < (path?.length ?? 0)
      if (finished && !enabled.length && !required) break
      const selected = required
        ? expected?.selected
        : (choose?.(enabled, index) ?? enabled[0])
      const mismatch = required
        ? !expected ||
          !Array.isArray(expected.enabled) ||
          expected.enabled.length !== enabled.length ||
          enabled.some((name, i) => expected.enabled[i] !== name)
        : replay !== undefined
      if (
        finished ||
        mismatch ||
        !selected ||
        !enabled.includes(selected) ||
        index >= limit
      ) {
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
      offsets.push(events)
      decisions.push({ enabled, selected })
      queue.release(selected, enabled.indexOf(selected))
    }
    const outcome = await task
    if (!trace) return right({ outcome, decisions, timeline: '' })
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
    return right({ outcome, decisions, snapshot, timeline: lines.join('\n') })
  } catch (cause) {
    await stop()
    return toRejectedLeft(cause)
  }
}
