import {
  all,
  collect,
  firstOf,
  validate,
  either,
  type Either,
  acquire,
  left,
  right,
  resource,
  scoped,
  spawn,
} from '@big-time/yeet'

// Leave every export inferred. An annotation here can hide a non-portable
// alias or a private symbol from the declaration emitter.
const press = resource(() => ({ print: () => 1 }), {
  release: () => left({ _tag: 'Jam' }),
})

export function* build() {
  return yield* press
}

export function* mixed(available = true) {
  if (!available) return yield* left('missing')
  yield* resource(() => 1, { release: () => left('blocked') })
  return yield* press
}

export const composite = resource(() => mixed(true))
export const race = await scoped((s) =>
  s.forkRace([() => right('east'), () => right('west')]),
)

export async function* print() {
  const printer = yield* press
  return printer.print()
}

export const edition = await scoped(print)
export const publish = () => scoped(print)
export const open = () =>
  acquire(
    () => 42,
    () => {},
  )
export const monitor = () => spawn(print)
export const plain = await scoped(async function* () {
  return yield* open()
})

export async function start(office: import('@big-time/yeet').ScopeSignal) {
  return office.fork(print)
}

export function decline() {
  return left({ _tag: 'Jam' })
}

export function plainBatch<E, A>(input: Either<E, A>) {
  return all([decline(), input])
}

export function relay<E, A>(input: Either<E, A>) {
  return either(function* () {
    return { value: yield* input }
  })
}

export const forwardedBatch = all([decline(), edition])

export function fallback<T extends Either<unknown, unknown>>(input: T) {
  return firstOf([input])
}

export function verify<T extends Either<unknown, unknown>>(input: T) {
  return validate(function* (check) {
    yield* check(input)
    return 7
  })
}

export function partition<T extends Either<unknown, unknown>>(input: T) {
  return collect([input])
}

export function searchRows<T extends Either<unknown, unknown>>(
  rows: () => Generator<T, void>,
) {
  return firstOf(rows)
}
