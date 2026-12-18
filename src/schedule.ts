import { setImmediate } from 'node:timers/promises'

import { toRejectedLeft, type Rejected } from './async.ts'
import { createTrace, formatTrace, type TraceSnapshot } from './diagnostics.ts'
import { left, right, type Either } from './either.ts'

export type Gate = (label: string) => Promise<void>
export type Controls = {
  readonly gate: Gate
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
  /** Require the same enabled gates and choices at every decision. */
  readonly replay?: Schedule
  /** Capture scoped operations and interleave decisions in the timeline. */
  readonly trace?: boolean
  /** Maximum gate decisions. Defaults to 256. */
  readonly limit?: number
}

export async function runSchedule<T>(
  scenario: Scenario<T>,
  options: ScheduleOptions,
  choose?: Choose,
  prefix?: readonly Decision[],
): Promise<Either<ScheduleError, Run<T>>> {
  const parent = new AbortController()
  let events = 0
  const trace = options.trace
    ? createTrace({
        signal: parent.signal,
        onEvent: () => {
          events++
        },
      })
    : undefined
  const pending = new Map<string, () => void>()
  const counts = new Map<string, number>()
  const decisions: Decision[] = []
  const offsets: number[] = []
  const status = { finished: false, failed: false }
  const limit = options.limit ?? 256
  let draining = false
  let remaining = limit
  const gate: Gate = async (label) => {
    if (draining && remaining-- > 0) return Promise.resolve()
    const n = (counts.get(label) ?? 0) + 1
    counts.set(label, n)
    return new Promise<void>((resolve) => pending.set(`${label}#${n}`, resolve))
  }
  async function stop() {
    draining = true
    parent.abort('schedule stopped')
    for (const release of pending.values()) release()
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
        gate,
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
      const enabled = [...pending.keys()].sort()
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
        !pending.has(selected) ||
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
      const release = pending.get(selected)!
      pending.delete(selected)
      release()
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
