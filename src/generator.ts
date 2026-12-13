import { toRejectedLeft } from './async.ts'
import { type Either, type Left, right } from './either.ts'

type MaybeLeft = { readonly _tag?: unknown }

export function finishEither(ret: unknown): Either<any, any> {
  return ret !== null &&
    typeof ret === 'object' &&
    (ret as MaybeLeft)._tag === 'Left'
    ? (ret as unknown as Left<any>)
    : right(ret)
}

export function runSync<Eff extends Either<any, any>, Ret>(
  gen: Generator<Eff, Ret, unknown>,
): Either<any, any> {
  let next = gen.next()
  while (!next.done) {
    const eff = next.value
    if (eff._tag === 'Left') {
      gen.return(undefined as Ret)
      return eff
    }
    next = gen.next(eff.value)
  }
  return finishEither(next.value)
}

export async function runAsync<Eff extends Either<any, any>, Ret>(
  gen: AsyncGenerator<Eff, Ret, unknown>,
): Promise<Either<any, any>> {
  try {
    let next = await gen.next()
    while (!next.done) {
      const eff = next.value
      if (eff._tag === 'Left') {
        await gen.return(undefined as Ret)
        return eff
      }
      next = await gen.next(eff.value)
    }
    return finishEither(next.value)
  } catch (cause) {
    return toRejectedLeft(cause)
  }
}
