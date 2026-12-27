import {
  compareObservations,
  type Difference,
  type Observations,
} from './comparison.ts'
import { type Either } from './either.ts'
import { schedule, type Scenario, type Schedule } from './testing.ts'
import { assertTraceLifetimes } from './trace-invariants.test-helper.ts'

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
  return compareObservations(expected, run.value.outcome)
}
