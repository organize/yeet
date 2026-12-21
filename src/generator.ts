import type { ScopedStep } from './iteration.ts'

import { rejected, suppressed, toRejectedLeft } from './async.ts'
import { type Either, isEither, Left, right } from './either.ts'

export function finishEither(ret: unknown): Either<any, any> {
  return isEither(ret) ? ret : right(ret)
}

// Stream callbacks discard successful values and classify their own
// defects. Both consumers share delegation and iterator unwinding.
type Completion = {
  finish: (value: unknown) => Either<unknown, unknown>
  defect: (cause: unknown) => Left<unknown>
}
const sequential: Completion = { finish: finishEither, defect: toRejectedLeft }

export function runSync<Eff extends Either<any, any>, Ret>(
  gen: Generator<Eff, Ret, unknown>,
  completion: Completion = sequential,
): Either<any, any> {
  let next = gen.next()
  while (!next.done) {
    const eff = next.value
    if (eff._tag === 'Left') {
      let closed
      try {
        closed = gen.return(undefined as Ret)
      } catch (cause) {
        return completion.defect(suppressed(eff.error, [rejected(cause)]))
      }
      if (closed.done && !(closed.value instanceof Left)) return eff
      const failures = drainSync(gen, closed)
      return failures.length
        ? completion.defect(suppressed(eff.error, failures))
        : eff
    }
    next = gen.next(eff.value)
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
      let eff: ScopedStep = next.value
      if (eff._tag === 'Owned')
        eff = toRejectedLeft(
          new TypeError('Delegate acquire and spawn inside a scope'),
        )
      if (eff._tag === 'Left') {
        let closed
        try {
          closed = await gen.return(undefined as Ret)
        } catch (cause) {
          return completion.defect(suppressed(eff.error, [rejected(cause)]))
        }
        if (closed.done && !(closed.value instanceof Left)) return eff
        const failures = await drainAsync(gen, closed)
        return failures.length
          ? completion.defect(suppressed(eff.error, failures))
          : eff
      }
      next = await gen.next(eff.value)
    }
    return completion.finish(next.value)
  } catch (cause) {
    return completion.defect(cause)
  }
}

// return() can suspend in a delegated finally. Even on a bare Right,
// next() would let the caller of yield* resume past the failed step.
// Keep returning through enclosing finally blocks until the frame closes.
function drainSync(
  gen: Generator<Either<unknown, unknown>, unknown, unknown>,
  step: IteratorResult<Either<unknown, unknown>, unknown>,
): unknown[] {
  const failures: unknown[] = []
  try {
    while (!step.done) {
      if (step.value._tag === 'Left') failures.push(step.value.error)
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
      if (step.value._tag === 'Left') failures.push(step.value.error)
      step = await gen.return(undefined)
    }
    if (step.value instanceof Left) failures.push(step.value.error)
  } catch (cause) {
    failures.push(rejected(cause))
  }
  return failures
}
