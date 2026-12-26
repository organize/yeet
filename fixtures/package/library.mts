import { acquire, left, resource, scoped, spawn } from '@big-time/yeet'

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
