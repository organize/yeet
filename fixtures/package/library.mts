import {
  all,
  collect,
  firstOf,
  validate,
  either,
  type Either,
  type Outcome,
  acquire,
  left,
  resource,
  scoped,
  spawn,
} from '@big-time/yeet'

// Leave every export inferred. An annotation here can hide a non-portable
// alias or a private symbol from the declaration emitter.
const press = resource(() => ({ print: () => 1 }), {
  release: () => left({ _tag: 'Jam' }),
})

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

export function relay<E, A>(input: Outcome<E, A>) {
  return either(function* () {
    return { value: yield* input }
  })
}

export const forwardedBatch = all([decline(), edition])

export function fallback<T extends Outcome<unknown, unknown>>(input: T) {
  return firstOf([input])
}

export function verify<T extends Outcome<unknown, unknown>>(input: T) {
  return validate(function* (check) {
    yield* check(input)
    return 7
  })
}

export function partition<T extends Outcome<unknown, unknown>>(input: T) {
  return collect([input])
}

export function searchRows<T extends Outcome<unknown, unknown>>(
  rows: () => Generator<T, void>,
) {
  return firstOf(rows)
}
