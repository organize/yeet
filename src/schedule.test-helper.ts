import { setImmediate } from 'node:timers/promises'

import { createTrace, formatTrace, type TraceSnapshot } from './diagnostics.ts'
import { left, right, type Either } from './either.ts'
import { mulberry32 } from './fuzz-random.test-helper.ts'

export type Gate = (label: string) => Promise<void>
export type Controls = {
  gate: Gate
  signal: AbortSignal
  abort: (reason: unknown) => void
}
type Decision = { enabled: string[]; selected: string }
type Schedule = { decisions: Decision[] }
type Divergence = {
  _tag: 'Diverged' | 'Blocked' | 'Limit'
  index: number
  expected: Decision | undefined
  enabled: string[]
}
type Run<T> = Schedule & {
  outcome: T
  snapshot?: TraceSnapshot
  timeline: string
}
type Scenario<T> = (controls: Controls) => Promise<T>
type Choose = (enabled: string[], index: number) => string

// Only explicit gates are controlled. One host turn drains their promise
// continuations. Scenarios must not depend on real timers or external I/O.
export async function schedule<T>(
  scenario: Scenario<T>,
  options: {
    replay?: Schedule
    choose?: Choose
    trace?: boolean
    limit?: number
  } = {},
): Promise<Either<Divergence, Run<T>>> {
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
  const status = { finished: false }
  const limit = options.limit ?? 256
  let draining = false
  let remaining = limit
  const gate: Gate = async (label) => {
    if (draining && remaining-- > 0) return Promise.resolve()
    const n = (counts.get(label) ?? 0) + 1
    counts.set(label, n)
    return new Promise<void>((resolve) => pending.set(`${label}#${n}`, resolve))
  }
  const task = scenario({
    gate,
    signal: trace?.signal ?? parent.signal,
    abort: (reason) => parent.abort(reason),
  })
  // Observe rejections immediately. Scenario defects must still fail the test.
  void task.then(
    () => {
      status.finished = true
    },
    () => {
      status.finished = true
    },
  )
  for (;;) {
    await setImmediate()
    const { finished } = status
    const index = decisions.length
    const enabled = [...pending.keys()].sort()
    const expected = options.replay?.decisions[index]
    if (finished && !enabled.length && !expected) break
    const selected = !enabled.length
      ? undefined
      : options.replay
        ? expected?.selected
        : (options.choose?.(enabled, index) ?? enabled[0])
    const mismatch =
      options.replay &&
      (!expected ||
        expected.enabled.length !== enabled.length ||
        enabled.some((name, i) => expected.enabled[i] !== name))
    if (
      finished ||
      mismatch ||
      !selected ||
      !pending.has(selected) ||
      index >= limit
    ) {
      draining = true
      // Allow cooperative cleanup a bounded drain even on a stale replay.
      if (finished) await task
      parent.abort('schedule stopped')
      for (const release of pending.values()) release()
      await setImmediate()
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
}

// Explore every enabled branch of a finite scenario, rerunning each prefix
// from fresh state. Never infer enabledness from the recorded timeline.
export async function* enumerate<T>(
  scenario: Scenario<T>,
): AsyncGenerator<Run<T>> {
  const stack: string[][] = [[]]
  while (stack.length) {
    const prefix = stack.pop()!
    const run = await schedule(scenario, {
      choose: (enabled, i) => prefix[i] ?? enabled[0]!,
    })
    if (run._tag === 'Left') throw new Error(JSON.stringify(run.error))
    const { decisions } = run.value
    for (let i = prefix.length; i < decisions.length; i++) {
      for (const alternative of decisions[i]!.enabled.slice(1)) {
        stack.push([
          ...decisions.slice(0, i).map((d) => d.selected),
          alternative,
        ])
      }
    }
    yield run.value
  }
}

export type Incident<P> = Schedule & {
  seed: number
  trial: number
  plan: P
  invariant: string
}

// Shrink the input and non-default choices to a local minimum. Recompute
// enabled sets after each edit. Only the same invariant can accept an edit.
export async function explore<P, T>(options: {
  seed: number
  runs: number
  generate: (random: () => number) => P
  smaller: (plan: P) => Iterable<P>
  run: (plan: P, controls: Controls) => Promise<T>
  check: (plan: P, outcome: T) => string | undefined
}): Promise<Incident<P> | undefined> {
  const random = mulberry32(options.seed)
  const execute = async (plan: P, choose: Choose) => {
    const run = await schedule(async (c) => options.run(plan, c), { choose })
    if (run._tag === 'Left') throw new Error(JSON.stringify(run.error))
    return {
      plan,
      decisions: run.value.decisions,
      invariant: options.check(plan, run.value.outcome),
    }
  }
  for (let trial = 0; trial < options.runs; trial++) {
    let current = await execute(
      options.generate(random),
      (enabled) => enabled[Math.floor(random() * enabled.length)]!,
    )
    const invariant = current.invariant
    if (!invariant) continue
    for (;;) {
      const choices = current.decisions
        .filter((d) => d.selected !== d.enabled[0])
        .map((d) => d.selected)
      const simplify = async (plan: P, preferences: string[]) => {
        let next = 0
        const candidate = await execute(plan, (enabled) => {
          const preferred = preferences[next]
          if (preferred && enabled.includes(preferred)) {
            next++
            return preferred
          }
          return enabled[0]!
        })
        if (candidate.invariant !== invariant) return false
        current = candidate
        return true
      }
      let changed = false
      for (const plan of options.smaller(current.plan)) {
        if (await simplify(plan, choices)) {
          changed = true
          break
        }
      }
      if (changed) continue
      for (let i = 0; i < choices.length; i++) {
        if (await simplify(current.plan, choices.toSpliced(i, 1))) {
          changed = true
          break
        }
      }
      if (!changed)
        return {
          seed: options.seed,
          trial,
          plan: current.plan,
          decisions: current.decisions,
          invariant,
        }
    }
  }
  return undefined
}
