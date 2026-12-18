import { mulberry32 } from './fuzz-random.test-helper.ts'
import {
  runSchedule,
  type Choose,
  type Controls,
  type Schedule,
} from './schedule.ts'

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
    const run = await runSchedule(async (c) => options.run(plan, c), {}, choose)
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
