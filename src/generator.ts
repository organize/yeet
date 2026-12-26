import type { Owned, ScopedStep } from './iteration.ts'

import { type Rejected, rejected, suppressed, toRejectedLeft } from './async.ts'
import { type Either, isOutcome, Left, right } from './either.ts'

export function finishEither(ret: unknown): Either<any, any> {
  return isOutcome(ret) ? ret : right(ret)
}

// Stream callbacks discard successful values and classify their own
// defects. Both consumers share delegation and iterator unwinding.
type Completion = {
  finish: (value: unknown) => Either<unknown, unknown>
  defect: (cause: unknown) => Left<unknown>
}
const sequential: Completion = { finish: finishEither, defect: toRejectedLeft }

// Untyped callers can also delegate a sync resource, whose opening
// instruction has no outcome tag. Never resume it without an owner.
function sequentialFailure(step: Left<unknown> | Owned<unknown>) {
  if (step._tag === 'Left') return step
  return toRejectedLeft(
    new TypeError('Delegate resources, acquire and spawn inside a scope'),
  )
}

export function runSync<Eff extends Either<any, any>, Ret>(
  gen: Generator<Eff, Ret, unknown>,
  completion: Completion = sequential,
): Either<any, any> {
  let next = gen.next()
  while (!next.done) {
    const step = next.value
    if (step._tag !== 'Right') {
      const eff = sequentialFailure(step)
      let closed
      try {
        closed = gen.return(undefined as Ret)
      } catch (cause) {
        return completion.defect(suppressed(eff.error, [rejected(cause)]))
      }
      if (closed.done && !(closed.value instanceof Left)) return eff
      const failures = drainSync(gen, closed)
      return failures.length
        ? completion.defect(
            suppressed(eff.error, failures as [unknown, ...unknown[]]),
          )
        : eff
    }
    next = gen.next(step.value)
  }
  return completion.finish(next.value)
}

export async function runAsync<Eff extends ScopedStep, Ret>(
  gen: AsyncGenerator<Eff, Ret, unknown>,
  completion: Completion = sequential,
): Promise<Either<any, any>> {
  try {
    let next = await gen.next()
    while (!next.done) {
      const step: ScopedStep = next.value
      if (step._tag !== 'Right') {
        const eff = sequentialFailure(step)
        let closed
        try {
          closed = await gen.return(undefined as Ret)
        } catch (cause) {
          return completion.defect(suppressed(eff.error, [rejected(cause)]))
        }
        if (closed.done && !(closed.value instanceof Left)) return eff
        const failures = await drainAsync(gen, closed)
        return failures.length
          ? completion.defect(
              suppressed(eff.error, failures as [unknown, ...unknown[]]),
            )
          : eff
      }
      next = await gen.next(step.value)
    }
    return completion.finish(next.value)
  } catch (cause) {
    return completion.defect(cause)
  }
}

export function blockedStep(): Rejected {
  return rejected(
    new TypeError(
      'Cannot start a resource or child while unwinding. Register cleanup before failure.',
    ),
  )
}

// return() can suspend in a delegated finally. Even on a bare Right,
// next() would let the caller of yield* resume past the failed step.
// Keep returning through enclosing finally blocks until the frame closes.
function recordStep(step: ScopedStep<unknown, unknown>, failures: unknown[]) {
  if (step._tag === 'Left') failures.push(step.error)
  else if (step._tag !== 'Right') failures.push(blockedStep())
}

function drainSync(
  gen: Generator<Either<unknown, unknown>, unknown, unknown>,
  step: IteratorResult<Either<unknown, unknown>, unknown>,
): unknown[] {
  const failures: unknown[] = []
  try {
    while (!step.done) {
      recordStep(step.value, failures)
      step = gen.return(undefined)
    }
    if (step.value instanceof Left) failures.push(step.value.error)
  } catch (cause) {
    failures.push(rejected(cause))
  }
  return failures
}

export async function drainAsync(
  gen: AsyncGenerator<ScopedStep<unknown, unknown>, unknown, unknown>,
  step: IteratorResult<ScopedStep<unknown, unknown>, unknown>,
): Promise<unknown[]> {
  const failures: unknown[] = []
  try {
    while (!step.done) {
      recordStep(step.value, failures)
      step = await gen.return(undefined)
    }
    if (step.value instanceof Left) failures.push(step.value.error)
  } catch (cause) {
    failures.push(rejected(cause))
  }
  return failures
}
