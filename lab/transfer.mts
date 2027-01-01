import assert from 'node:assert/strict'
import { createHook } from 'node:async_hooks'

// A generator ignores the argument of its first next(). Prime each desk
// once so even the first incoming message goes to a suspended yield.
const ready = Symbol('ready')

type Desk = Generator<typeof ready | [string, number], string | void, number>

function close(cursor: Desk) {
  // A finally can yield again. Refuse its transfer and keep unwinding.
  while (!cursor.return(undefined).done) {}
}

function relay(
  desks: Record<string, () => Desk>,
  first: string,
  input: number,
) {
  using owner = new DisposableStack()
  const waiting = new Map<string, Desk>()
  for (const [name, open] of Object.entries(desks)) {
    const cursor = open()
    owner.defer(() => close(cursor))
    const step = cursor.next()
    if (step.done || step.value !== ready) throw new Error('Desk did not park')
    waiting.set(name, cursor)
  }

  let name = first
  let message = input
  // Only this loop calls next. A desk can pick any destination, including
  // itself, without calling a generator that is already running.
  for (;;) {
    const cursor = waiting.get(name)
    if (!cursor) throw new Error(`Unknown desk ${name}`)
    const step = cursor.next(message)
    if (step.done) return step.value
    if (step.value === ready) throw new Error('Already parked')
    ;[name, message] = step.value
  }
}

function destination(name: string, n: number) {
  if (name === 'dispatch') return n % 2 ? 'post' : 'rail'
  return name === 'post' ? 'rail' : 'dispatch'
}

// The same routing rule in a single ordinary function.
function loop(n: number) {
  let name = 'dispatch'
  while (n > 0) name = destination(name, n--)
  return name
}

function office(log: string[]) {
  function desk(name: string) {
    return function* (): Desk {
      using _key = {
        [Symbol.dispose]() {
          log.push(`close ${name}`)
        },
      }
      let n = yield ready
      while (n > 0) {
        if (n <= 5) log.push(`${name} ${n}`)
        n = yield [destination(name, n), n - 1]
      }
      return name
    }
  }
  return { dispatch: desk('dispatch'), post: desk('post'), rail: desk('rail') }
}

// Even a self-transfer is legal once the current frame has yielded.
assert.equal(
  relay(
    {
      *solo(): Desk {
        const n = yield ready
        const reply = yield ['solo', n + 1]
        return String(reply)
      },
    },
    'solo',
    41,
  ),
  '42',
)

const log: string[] = []
assert.equal(relay(office(log), 'dispatch', 5), loop(5))
assert.deepEqual(log, [
  'dispatch 5',
  'post 4',
  'rail 3',
  'dispatch 2',
  'rail 1',
  'close dispatch',
  'close rail',
  'close post',
])

// A queued job cannot interleave. Count native promise initializations
// separately on Node, where the async hooks probe is available.
let interrupted = false
queueMicrotask(() => {
  interrupted = true
})
let promises = 0
const hook = process.versions.bun
  ? undefined
  : createHook({
      init(_, type) {
        if (type === 'PROMISE') promises++
      },
    })
const transfers = 1_000_000
const desks = office([])
const expected = loop(transfers)
hook?.enable()
try {
  assert.equal(relay(desks, 'dispatch', transfers), expected)
} finally {
  hook?.disable()
}
assert.equal(interrupted, false)
if (hook) assert.equal(promises, 0)
console.log(
  transfers,
  'transfers in one turn',
  hook ? `· ${promises} promises` : '',
)

// One participant cannot jump into a running peer by calling it directly.
function* caller() {
  yield ready
  other.next()
}
function* callee() {
  yield ready
  active.next()
}
const active = caller()
const other = callee()
active.next()
other.next()
assert.throws(() => active.next(), TypeError)

const shutdown: string[] = []
assert.throws(
  () =>
    relay(
      {
        *sender(): Desk {
          yield ready
          yield ['missing', 0]
        },
        *parked(): Desk {
          try {
            try {
              yield ready
            } finally {
              shutdown.push('attempt')
              yield ['sender', 1]
              shutdown.push('resumed')
            }
          } finally {
            shutdown.push('closed')
          }
        },
      },
      'sender',
      1,
    ),
  /Unknown desk missing/,
)
assert.deepEqual(shutdown, ['attempt', 'closed'])
