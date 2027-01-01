import assert from 'node:assert/strict'
import { createHook } from 'node:async_hooks'
import { readFile } from 'node:fs/promises'

import type {
  Either,
  Exit,
  ExitError,
  Left,
  ScopeSignal,
} from '../src/index.ts'
import type { Owned } from '../src/protocol.ts'
import type { Controls } from '../src/testing.ts'

// #region ports
// The payload and identity occur in both input and output positions.
// Neither can widen through a structural annotation. The function erases.
declare const payload: unique symbol
type PortId = symbol | { readonly key: string | symbol }
type Step = {
  readonly kind: 'send' | 'receive'
  readonly id: PortId
  readonly [payload]: unknown
}
type On<K extends Step['kind'], Id extends PortId, T> = {
  readonly kind: K
  readonly id: Id
  readonly [payload]: (value: T, id: Id) => T
}

// #endregion

// #region generator
function generatorPort<T>() {
  return function <const Id extends PortId>(
    id: Id & (symbol extends Id ? never : unknown),
  ) {
    // Every evaluation of this class creates a fresh private name, even
    // when a caller reuses the same symbol and payload type.
    class Ticket {
      readonly kind = 'receive'
      readonly id: Id = id
      declare readonly [payload]: (value: T, id: Id) => T
    }

    class Offer {
      declare readonly [payload]: (value: T, id: Id) => T
      readonly kind = 'send'
      readonly id: Id = id
      #value: T
      #state: 'open' | 'closed' | Ticket = 'open'

      constructor(value: T) {
        this.#value = value
      }

      static take(packet: Step | undefined, ticket: Ticket) {
        if (!packet || !(#value in packet)) throw new TypeError('Foreign offer')
        if (packet.#state !== 'open') throw new TypeError('Spent offer')
        packet.#state = ticket
        return packet.#value
      }

      *wait(): Generator<On<'send', Id, T>, void, Step> {
        try {
          const receipt = yield this
          if (typeof this.#state !== 'object' || receipt !== this.#state)
            throw new TypeError('Wrong receipt')
        } finally {
          this.#state = 'closed'
        }
      }
    }

    function send(value: T) {
      return new Offer(value).wait()
    }

    function* receive(): Generator<On<'receive', Id, T>, T, Step> {
      const ticket = new Ticket()
      const packet = yield ticket
      return Offer.take(packet, ticket)
    }

    return { send, receive }
  }
}

// #endregion

// #region matching
// Flip each member independently, retaining the exact identity and the
// invariant payload function. A private wait contributes no public step.
type Opposite = { send: 'receive'; receive: 'send' }
type Dual<S> = S extends Step
  ? symbol extends S['id']
    ? unknown
    : Step['kind'] extends S['kind']
      ? unknown
      : {
          readonly kind: Opposite[S['kind']]
          readonly id: S['id']
          readonly [payload]: S[typeof payload]
        }
  : never
type Compatible<L, R> = [Dual<L>, Dual<R>] extends [R, L] ? unknown : never

function close(cursor: Iterator<unknown, unknown, Step>) {
  while (cursor.return?.().done === false) {}
}

// Only the driver's two operations. The function property (unlike a
// method) rejects a generator whose next argument is narrower than Step.
interface Peer<Y, A> {
  next: (...args: [] | [Step]) => IteratorResult<Y, A>
  return(value: A): IteratorResult<Y, A>
}
// #endregion

// C5. Each operation is its own iterable, iterator, suspended result
// and message. yield* forwards that result. Never recycle its identity.
// #region compact
interface Operation<Y, A> {
  next(): IteratorResult<Y, A>
  next(step: Step): IteratorResult<Y, A>
  return(value: A): IteratorResult<Y, A>
  throw(reason: unknown): IteratorResult<Y, A>
  [Symbol.iterator](): Operation<Y, A>
}
// All successful sends finish with the same immutable void result.
// Each receive still returns an independent snapshot of its payload.
const empty = Object.freeze({ done: true, value: undefined } as const)

// The fixed fields live on the prototypes as read-only data properties.
// Only the payload and private state vary between operations.
class Handoff {
  get value() {
    return this
  }
  declare readonly done: false
  static {
    Object.defineProperty(this.prototype, 'done', { value: false })
  }
  [Symbol.iterator]() {
    return this
  }
}

function compactPort<T>() {
  return function <const Id extends PortId>(
    id: Id & (symbol extends Id ? never : unknown),
  ) {
    let take: (packet: Step | undefined, ticket: Ticket) => T
    class Offer extends Handoff {
      declare readonly [payload]: (value: T, id: Id) => T
      declare readonly kind: 'send'
      declare readonly id: Id
      static {
        Object.defineProperties(this.prototype, {
          kind: { value: 'send' },
          id: { value: id },
        })
      }
      #data: T
      #state: 'new' | 'open' | Ticket | 'closed' = 'new'
      constructor(value: T) {
        super()
        this.#data = value
      }

      // Keep the private-field check and claim in this port's closure.
      // No public method can directly assign the acknowledgement.
      static {
        take = (packet, ticket) => {
          if (!packet || !(#data in packet))
            throw new TypeError('Foreign offer')
          if (packet.#state !== 'open') throw new TypeError('Spent offer')
          packet.#state = ticket
          return packet.#data
        }
      }
      next(ack?: Step): IteratorResult<On<'send', Id, T>, void> {
        const ticket = this.#state
        if (ticket === 'new') {
          this.#state = 'open'
          return this
        }
        // Close before checking. Even a failed acknowledgement spends
        // the offer. A second pull cannot turn that failure into success.
        this.#state = 'closed'
        if (typeof ticket !== 'object' || ticket !== ack)
          throw new TypeError('Wrong receipt')
        return empty
      }
      return(value?: void) {
        this.#state = 'closed'
        return { done: true, value } as const
      }
      throw(reason: unknown): never {
        this.#state = 'closed'
        throw reason
      }
    }

    class Ticket extends Handoff {
      declare readonly [payload]: (value: T, id: Id) => T
      declare readonly kind: 'receive'
      declare readonly id: Id
      static {
        Object.defineProperties(this.prototype, {
          kind: { value: 'receive' },
          id: { value: id },
        })
      }
      #state: 'new' | 'open' | 'closed' = 'new'
      next(packet?: Step): IteratorResult<On<'receive', Id, T>, T> {
        if (this.#state === 'new') {
          this.#state = 'open'
          return this
        }
        if (this.#state === 'closed') throw new TypeError('Spent ticket')
        this.#state = 'closed'
        return { done: true, value: take(packet, this) }
      }
      return(value: T) {
        this.#state = 'closed'
        return { done: true, value } as const
      }
      throw(reason: unknown): never {
        this.#state = 'closed'
        throw reason
      }
    }

    function send(value: T): Operation<On<'send', Id, T>, void> {
      return new Offer(value)
    }
    function receive(): Operation<On<'receive', Id, T>, T> {
      return new Ticket()
    }
    return { send, receive }
  }
}
// #endregion

const compact = process.argv.includes('--compact')
const port = compact ? compactPort : generatorPort

function exchange<L extends Step, A, R extends Step, B>(
  left: Peer<L, A>,
  right: Peer<R, B> & NoInfer<Compatible<L, R>>,
): readonly [A, B] {
  using owner = new DisposableStack()
  owner.defer(() => close(left))
  owner.defer(() => close(right))
  let a = left.next()
  let b = right.next()
  while (!a.done && !b.done) {
    const x = a.value
    const y = b.value
    if (x.kind === y.kind || x.id !== y.id) throw new Error('No matching peer')
    // Each participant gets the other one's suspended step. Run the
    // receiver up to its next suspension before acknowledging the sender.
    if (x.kind === 'send') {
      b = right.next(x)
      a = left.next(y)
    } else {
      a = left.next(y)
      b = right.next(x)
    }
  }
  if (a.done && b.done) return [a.value, b.value]
  throw new Error('Peer left early')
}

// #region channels
const demandId = Symbol('demand')
const receiptId = Symbol('receipt')
const demand = port<number>()(demandId)
const receipt = port<{ read: number }>()(receiptId)
// #endregion

const pageId = Symbol('page')
const page = port<Uint8Array>()(pageId)

// Each helper contributes its own operations to the inferred protocol.
function* read(size: number) {
  yield* demand.send(size)
  return yield* page.receive()
}

function* print(log: string[]) {
  let text = ''
  let size = 1
  for (;;) {
    const bytes = yield* read(size)
    log.push(`read ${bytes.length}`)
    text += String.fromCharCode(...bytes)
    if (bytes.length < size) break
    size += bytes.length
  }
  yield* receipt.send({ read: text.length })
  return text
}

function* offer(bytes: Uint8Array<ArrayBuffer>, log: string[]) {
  using _page = {
    [Symbol.dispose]() {
      bytes.buffer.transfer()
      log.push('free')
    },
  }
  yield* page.send(bytes)
}

function* scan(text: string, log: string[]) {
  for (const char of text) assert.ok(char.charCodeAt(0) < 128, 'Expected ASCII')
  let offset = 0
  for (;;) {
    const size = yield* demand.receive()
    log.push(`request ${size}`)
    const part = text.slice(offset, offset + size)
    offset += part.length
    const bytes = Uint8Array.from(part, (c) => c.charCodeAt(0))
    yield* offer(bytes, log)
    assert.equal(bytes.byteLength, 0)
    if (part.length < size) break
  }
  const proof = yield* receipt.receive()
  assert.equal(proof.read, offset)
  return proof
}

type Same<A, B> = 0 extends 1 & A ? false : [A, B] extends [B, A] ? true : false
type Pages =
  | On<'send', typeof demandId, number>
  | On<'receive', typeof pageId, Uint8Array>
const extracted: Same<
  ReturnType<typeof read>,
  Generator<Pages, Uint8Array, Step>
> = true
assert.ok(extracted)

const log: string[] = []
const result = exchange(scan('NOW!', log), print(log))
const exact: Same<typeof result, readonly [{ read: number }, string]> = true
assert.ok(exact)
assert.deepEqual(result, [{ read: 4 }, 'NOW!'])
assert.deepEqual(log, [
  'request 1',
  'read 1',
  'free',
  'request 2',
  'read 2',
  'free',
  'request 4',
  'read 1',
  'free',
])
console.log(result, log)

// The same pair can be driven in either order. Include EOF on an exact
// boundary, when reading the final full page requires one more request.
for (const length of [0, 1, 2, 3, 7, 8, 31, 255]) {
  const text = 'x'.repeat(length)
  const events: string[] = []
  assert.deepEqual(exchange(print(events), scan(text, events)), [
    text,
    { read: length },
  ])
  assert.equal(events.at(-1), 'free')
  assert.equal(
    events.filter((x) => x === 'free').length,
    Math.floor(Math.log2(length + 1)) + 1,
  )
}

// These bodies are type probes only. The runtime checks below exercise
// mistakes that still compile.
function* rejectedPrograms() {
  // @ts-expect-error a demand carries a number
  demand.send('1')
  // @ts-expect-error the two peers cannot both provide the demand
  exchange(demand.send(1), demand.send(2))
  // @ts-expect-error the peer never consumes the page or sends a receipt
  exchange(scan('x', []), demand.send(1))
  // @ts-expect-error the same check applies when the incomplete peer is first
  exchange(demand.send(1), scan('x', []))
  const otherId = Symbol('demand')
  const other = port<number>()(otherId)
  // @ts-expect-error same payload, different symbol
  exchange(demand.send(1), other.receive())
  const narrower = port<1>()(demandId)
  // @ts-expect-error the port's payload is invariant
  exchange(narrower.send(1), demand.receive())
  // @ts-expect-error a wider sender cannot satisfy a narrower reader either
  exchange(demand.send(1), narrower.receive())
  const widened: symbol = demandId
  // @ts-expect-error a widened symbol loses the port identity
  port<number>()(widened)
  // @ts-expect-error a structurally similar command lacks the port's brand
  demand.receive().next({ kind: 'send', id: demandId })
  function* impossible(): Generator<
    On<'send', typeof demandId, number>,
    void,
    never
  > {
    yield park(demand.send(1))
  }
  // @ts-expect-error a matching yield alone cannot make never resumable
  exchange(impossible(), demand.receive())
  // @ts-expect-error waiting support cannot relax the resume type
  void hybrid(impossible(), demand.receive())
  const erased: Peer<Step, void> = demand.send(1)
  // @ts-expect-error erased steps cannot establish a matching protocol
  void hybrid(erased, erased)
  const waiting = cachedServer(1, 1, () => Promise.resolve(1))
  // @ts-expect-error a wait cannot hide a missing port on the left
  void hybrid(demand.send(1), waiting)
  // @ts-expect-error an internal wait cannot substitute for a receipt
  void hybrid(waiting, demand.send(1))
  // @ts-expect-error the synchronous driver cannot service waits
  exchange(client(1), waiting)
  // @ts-expect-error delegating a send produces void
  const n: number = yield* demand.send(1)
  return n
}
// Construct the iterator without entering the generator body.
close(rejectedPrograms())

// TypeScript remembers which steps occur, but forgets their order.
function* backwards() {
  const bytes = yield* page.receive()
  yield* demand.send(bytes.length)
  yield* receipt.send({ read: bytes.length })
}
assert.throws(() => exchange(scan('NOW', []), backwards()), /No matching peer/)

// Two invocations with the very same id and type still create distinct
// private fields. The compiler cannot distinguish those two ports.
const duplicate = port<number>()(demandId)
assert.throws(
  () => exchange(demand.send(1), duplicate.receive()),
  /Foreign offer/,
)

function park<Y extends Step, A>(source: Peer<Y, A>) {
  const step = source.next()
  assert.ok(!step.done)
  return step.value
}

// A receiver can consume the offer once. Only its own ticket resumes
// the sender. A discarded offer must not outlive its suspended sender.
const writer = demand.send(7)
const packet = park(writer)
const first = demand.receive()
const ticket = park(first)
assert.deepEqual(first.next(packet), { done: true, value: 7 })
const late = demand.receive()
const wrong = park(late)
assert.throws(() => late.next(packet), /Spent offer/)
assert.throws(() => writer.next(wrong), /Wrong receipt/)
const missing = demand.receive()
missing.next()
assert.throws(() => missing.next(), /Foreign offer/)
const abandoned = demand.send(8)
const stale = park(abandoned)
close(abandoned)
const reader = demand.receive()
park(reader)
assert.throws(() => reader.next(stale), /Spent offer/)
assert.notEqual(ticket, wrong)

// Keep two transfers on the same port live at once. An acknowledgement
// is tied to exactly one claim, even with identical payloads.
const one = demand.send(7)
const two = demand.send(7)
const firstOffer = park(one)
const secondOffer = park(two)
const a = demand.receive()
const b = demand.receive()
const firstTicket = park(a)
const secondTicket = park(b)
assert.equal(firstOffer.kind, 'send')
assert.equal(firstOffer.id, demandId)
assert.equal(firstTicket.kind, 'receive')
assert.equal(firstTicket.id, demandId)
assert.notEqual(firstOffer, secondOffer)
assert.notEqual(firstTicket, secondTicket)
assert.deepEqual(b.next(secondOffer), { done: true, value: 7 })
assert.deepEqual(a.next(firstOffer), { done: true, value: 7 })
assert.deepEqual(one.next(firstTicket), { done: true, value: undefined })
assert.throws(() => two.next(firstTicket), /Wrong receipt/)
const again = demand.receive()
park(again)
assert.throws(() => again.next(secondOffer), /Spent offer/)

// An injected throw must invalidate the packet and preserve its cause.
const interruptedSend = demand.send(8)
const cancelledOffer = park(interruptedSend)
const interruption = new Error('interrupted send')
assert.throws(
  () => interruptedSend.throw(interruption),
  (e) => e === interruption,
)
const afterThrow = demand.receive()
park(afterThrow)
assert.throws(() => afterThrow.next(cancelledOffer), /Spent offer/)

if (compact) {
  // A step doubles as its cursor. Any attempt to drive the exposed
  // cursor early must fail closed when the owner subsequently resumes.
  const local = compactPort<number>()(demandId)
  const send = local.send(1)
  const record = send.next()
  assert.ok(!record.done)
  assert.equal(record.value, send)
  send.return()
  assert.throws(() => send.next(firstTicket), /Wrong receipt/)
  assert.equal(record.done, false)
  assert.equal(record.value, send)
  const unclaimed = local.receive()
  park(unclaimed)
  assert.throws(() => unclaimed.next(record.value), /Spent offer/)
  const loan = local.send(2)
  const accepted = local.receive()
  const proof = park(accepted)
  const message = park(loan)
  const settled = accepted.next(message)
  assert.deepEqual(settled, { done: true, value: 2 })
  assert.throws(() => accepted.next(message), /Spent ticket/)
  const ack = loan.next(proof)
  assert.ok(ack.done && Object.isFrozen(ack))
  assert.throws(() => loan.next(proof), /Wrong receipt/)
  assert.deepEqual(settled, { done: true, value: 2 })
  console.log('C5 · one-shot offers, replay and interrupted sends verified')
}

// The type system allows a borrower to return the view. Its backing
// store belongs to the sender, which detaches it after the handoff.
const leases: string[] = []
const [, escaped] = exchange(
  offer(new Uint8Array([42]), leases),
  page.receive(),
)
assert.equal(escaped.byteLength, 0)
assert.deepEqual(leases, ['free'])

function* twice(events: string[]) {
  try {
    yield* demand.send(1)
    yield* demand.send(2)
    events.push('extra')
  } finally {
    events.push('close sender')
  }
}
function* readTwice(events: string[]) {
  try {
    yield* demand.receive()
    yield* demand.receive()
    events.push('extra')
  } finally {
    events.push('close reader')
  }
}
const closed: string[] = []
assert.throws(
  () => exchange(twice(closed), demand.receive()),
  /Peer left early/,
)
assert.throws(
  () => exchange(demand.send(1), readTwice(closed)),
  /Peer left early/,
)
assert.deepEqual(closed, ['close sender', 'close reader'])

// Receiver failure happens before acknowledgement. Unwind the sender
// and keep both the original failure and the broken disposer.
const broken = new Error('jam')
const lost = new Error('paper lost')
function* post() {
  using _key = {
    [Symbol.dispose]() {
      throw broken
    },
  }
  yield* demand.send(1)
  assert.fail('Unexpected acknowledgement')
}
function* fail() {
  yield* demand.receive()
  throw lost
}
assert.throws(
  () => exchange(post(), fail()),
  (error) =>
    error instanceof SuppressedError &&
    error.error === broken &&
    error.suppressed === lost,
)

// Alternating sends, no queue. Successful completion with 100,000
// messages also tests that delegation depth is independent of trip count.
// #region client
const trips = 50_000
function* client(count = trips) {
  let n = 0
  for (let i = 0; i < count; i++) {
    yield* demand.send(n)
    n = (yield* receipt.receive()).read
  }
  return n
}
// #endregion

function* server(count = trips) {
  for (let i = 0; i < count; i++) {
    const n = yield* demand.receive()
    yield* receipt.send({ read: n + 1 })
  }
  return count
}
let interrupted = false
queueMicrotask(() => {
  interrupted = true
})
let promises = 0
const hook =
  process.versions.bun || process.argv.includes('--bench')
    ? undefined
    : createHook({
        init(_, type) {
          if (type === 'PROMISE') promises++
        },
      })
hook?.enable()
try {
  assert.deepEqual(exchange(client(), server()), [trips, trips])
} finally {
  hook?.disable()
}
assert.equal(interrupted, false)
if (hook) assert.equal(promises, 0)
console.log(
  trips * 2,
  'rendezvous in one turn',
  hook ? `· ${promises} promises` : '',
)

// #region hybrid
// C2. A wait is private to one peer. It contributes no operation to
// the other peer's protocol. The driver starts it only once parked.
const turn = Symbol('force one tick') // always-async benchmark control
const ready = Promise.resolve()
type Stop = Wait<unknown> | typeof turn

abstract class Wait<T> {
  readonly kind = 'wait'
  #start: () => Promise<T>
  #outcome:
    | IteratorReturnResult<Awaited<T>>
    | { done: false; cause: unknown }
    | undefined

  constructor(start: () => Promise<T>) {
    this.#start = start
  }

  get settled() {
    return this.#outcome !== undefined
  }

  protected take() {
    const result = this.#outcome
    if (!result) throw new Error('Missing completion')
    this.#outcome = undefined
    if (!result.done) throw result.cause
    return result
  }

  // One async frame for the whole run, regardless of the number of
  // waits. A rejection travels back to the yield* that asked for it.
  static async resume<A, B>(
    owner: DisposableStack | undefined,
    current: Stop,
    advance: () => Stop | readonly [A, B],
    signal?: AbortSignal,
  ) {
    using _owner = owner
    for (;;) {
      if (current === turn) await ready
      else {
        try {
          const start = current.#start
          current.#outcome = { done: true, value: await start() }
        } catch (cause) {
          // A stopped scope cannot resume the peer to deliver a rejection.
          // Let its owner distinguish the abort reason from a late defect.
          if (signal?.aborted) throw cause
          current.#outcome = { done: false, cause }
        }
      }
      const next = advance()
      if (next !== turn && !(next instanceof Wait)) return next
      current = next
    }
  }
}

// The scheduler needs the wait and its outcome. Only the requesting
// generator needs to know how to iterate it.
class Pause<T> extends Wait<T> {
  #used = false
  // yield* needs two results. The pause itself is the first one.
  // Its completion record doubles as the second on success.
  get done(): false {
    return false
  }
  get value(): Pause<T> {
    return this
  }
  [Symbol.iterator](): Iterator<Pause<T>, Awaited<T>, Step> {
    if (this.#used) throw new Error('Already awaited')
    return this
  }
  next(): IteratorResult<Pause<T>, Awaited<T>> {
    if (!this.#used) {
      this.#used = true
      return this
    }
    return this.take()
  }

  // Benchmark control with a separate generator frame for every wait.
  static *viaGenerator<T>(
    this: void,
    pause: Pause<T>,
  ): Generator<Pause<T>, Awaited<T>, Step> {
    if (pause.#used) throw new Error('Already awaited')
    pause.#used = true
    yield pause
    return pause.take().value
  }
}

type Action = Step | Wait<unknown>
type Pair<A, B> = readonly [A, B]

function hybrid<L extends Action, A, R extends Action, B>(
  left: Peer<L, A>,
  right: Peer<R, B> & NoInfer<Compatible<L, R>>,
): [L | R] extends [Step] ? Pair<A, B> : Pair<A, B> | Promise<Pair<A, B>>
function hybrid<L extends Action, A, R extends Action, B>(
  left: Peer<L, A>,
  right: Peer<R, B> & NoInfer<Compatible<L, R>>,
  always: boolean,
): Pair<A, B> | Promise<Pair<A, B>>
function hybrid<L extends Action, A, R extends Action, B>(
  left: Peer<L, A>,
  right: Peer<R, B>,
  always = false,
): Pair<A, B> | Promise<Pair<A, B>> {
  using owner = new DisposableStack()
  owner.defer(() => close(left))
  owner.defer(() => close(right))
  let a = left.next()
  let b = right.next()

  function advance(): Pair<A, B> | Stop {
    for (;;) {
      // Both peers can park. Start one thunk at a time, left first.
      // A peer may need a final wait even after its partner has returned.
      const x = a.done ? undefined : a.value
      const y = b.done ? undefined : b.value
      if (x?.kind === 'wait') {
        if (!x.settled) return x
        a = left.next()
        continue
      }
      if (y?.kind === 'wait') {
        if (!y.settled) return y
        b = right.next()
        continue
      }
      if (!x || !y) {
        if (a.done && b.done) return [a.value, b.value]
        throw new Error('Peer left early')
      }
      if (x.kind === y.kind || x.id !== y.id)
        throw new Error('No matching peer')
      if (x.kind === 'send') {
        b = right.next(x)
        a = left.next(y)
      } else {
        a = left.next(y)
        b = right.next(x)
      }
      if (always) return turn
    }
  }
  const next = advance()
  if (next !== turn && !(next instanceof Wait)) return next
  return Wait.resume<A, B>(owner.move(), next, advance)
}

// A cache hit stays on the current stack. Even a fulfilled promise
// counts as an explicit wait, so the fast path never probes a thenable.
function* cachedServer(
  count: number,
  stride: number,
  load: () => Promise<number>,
  via?: (pause: Pause<number>) => IterableIterator<Pause<number>, number, Step>,
) {
  let miss = Math.max(1, Math.floor(stride / 2))
  for (let i = 1; i <= count; i++) {
    const n = yield* demand.receive()
    let delta = 1
    if (stride && i === miss) {
      const pause = new Pause(load)
      delta = yield* via ? via(pause) : pause
      miss += stride
    }
    yield* receipt.send({ read: n + delta })
  }
  return count
}
// #endregion

const immediate = hybrid(client(3), server(3))
const syncType: Same<typeof immediate, readonly [number, number]> = true
assert.ok(syncType)
assert.deepEqual(immediate, [3, 3])
const hit = hybrid(
  client(3),
  cachedServer(3, 0, () => assert.fail('cache hit')),
)
const mixedType: Same<
  typeof hit,
  readonly [number, number] | Promise<readonly [number, number]>
> = true
assert.ok(mixedType)
assert.deepEqual(hit, [3, 3])

// Check the exact boundary using genuinely pending promises. On each
// resolution the driver's continuation precedes this test's next await.
// Every following ready exchange must finish inside that continuation.
const firstGate = Promise.withResolvers<number>()
const secondGate = Promise.withResolvers<number>()
const events: string[] = []
function* paced() {
  using _key = {
    [Symbol.dispose]() {
      events.push('close')
    },
  }
  for (let i = 0; i < 6; i++) {
    const n = yield* demand.receive()
    const delta =
      i === 2 || i === 4
        ? yield* new Pause(() => {
            events.push('park')
            return (i === 2 ? firstGate : secondGate).promise
          })
        : 1
    events.push(String(n))
    yield* receipt.send({ read: n + delta })
  }
  return 'done'
}
const blocked = hybrid(client(6), paced())
assert.ok(blocked instanceof Promise)
assert.deepEqual(events, ['0', '1', 'park'])
firstGate.resolve(2)
await ready
assert.deepEqual(events, ['0', '1', 'park', '2', '4', 'park'])
secondGate.resolve(3)
await ready
assert.deepEqual(events, [
  '0',
  '1',
  'park',
  '2',
  '4',
  'park',
  '5',
  '8',
  'close',
])
assert.deepEqual(await blocked, [9, 'done'])

// A suspended receiver ends the loan even if it is waiting on I/O.
// The sender can finish while the receiver still has work to do.
function* borrowed() {
  const view = yield* page.receive()
  const copy = view.slice()
  return yield* new Pause(() => {
    assert.equal(view.byteLength, 0)
    return Promise.resolve(copy[0])
  })
}
const releases: string[] = []
assert.deepEqual(
  await hybrid(offer(new Uint8Array([7]), releases), borrowed()),
  [undefined, 7],
)
assert.deepEqual(releases, ['free'])

// Throw at the requesting yield*, allow local recovery, and preserve
// both failures if an uncaught rejection unwinds a broken disposer.
const offline = new Error('offline')
function* recover() {
  try {
    yield* new Pause(() => Promise.reject(offline))
    assert.fail('Unexpected success')
  } catch (cause) {
    assert.equal(cause, offline)
  }
  const n = yield* demand.receive()
  yield* receipt.send({ read: n + 1 })
  return 'fallback'
}
assert.deepEqual(await hybrid(recover(), client(1)), ['fallback', 1])
function* offlineReader() {
  yield* new Pause(() => Promise.reject(offline))
  return yield* demand.receive()
}
const failed = hybrid(post(), offlineReader())
assert.ok(failed instanceof Promise)
await assert.rejects(
  failed,
  (error) =>
    error instanceof SuppressedError &&
    error.error === broken &&
    error.suppressed === offline,
)

// Exercise actual I/O rather than simulating readiness in every test.
function* fileServer() {
  const size = yield* demand.receive()
  const file = yield* new Pause(() => readFile(new URL(import.meta.url)))
  return yield* receipt.send({ read: file.subarray(0, size).length })
}
function* fileClient() {
  yield* demand.send(42)
  return (yield* receipt.receive()).read
}
assert.deepEqual(await hybrid(fileServer(), fileClient()), [undefined, 42])

console.log(
  'C2 · synchronous bursts, two pending gates, real file read and failed cleanup verified',
)

// C3 control. Two lazy pauses can each require the other one to
// start. Reproduce the cycle on the actual C2 driver before comparing
// shutdown policies in nightmare-ministry.mts.
async function switchTest(together: boolean) {
  const connected = Promise.withResolvers<void>()
  const lifted: string[] = []
  const finished: string[] = []
  function lift(end: string) {
    lifted.push(end)
    if (lifted.length === 2) connected.resolve()
    return connected.promise
  }
  // In this small control both lifts share a single, infallible
  // connection. Start both before awaiting either in the repaired case.
  const a = together ? lift('caller') : undefined
  const b = together ? lift('clerk') : undefined
  function* caller() {
    try {
      yield* new Pause(() => a ?? lift('caller'))
      yield* demand.send(42)
      return (yield* receipt.receive()).read
    } finally {
      finished.push('caller')
    }
  }
  function* clerk() {
    try {
      yield* new Pause(() => b ?? lift('clerk'))
      const read = yield* demand.receive()
      yield* receipt.send({ read })
    } finally {
      finished.push('clerk')
    }
  }
  const exchange = hybrid(caller(), clerk())
  assert.ok(exchange instanceof Promise)
  if (together) {
    assert.deepEqual(await exchange, [42, undefined])
    assert.deepEqual(lifted, ['caller', 'clerk'])
  } else {
    await ready
    assert.deepEqual(lifted, ['caller'])
    assert.deepEqual(finished, [])
    const shutdown = new Error('No connection')
    connected.reject(shutdown)
    await assert.rejects(exchange, (err) => err === shutdown)
    assert.deepEqual(lifted, ['caller'])
  }
  assert.deepEqual(finished.sort(), ['caller', 'clerk'])
}
await switchTest(false)
await switchTest(true)

const palette = process.argv.includes('--palette')
const dispatch = process.argv.includes('--dispatch')
const review = process.argv.includes('--contract')
if (
  !palette &&
  !dispatch &&
  !review &&
  process.argv.includes('--bench') &&
  !process.argv.includes('--compare')
) {
  const { measure } = await import('./measure.ts')
  const count = 32
  const shared = Promise.resolve(1)
  const cached = () => shared
  const fresh = () => Promise.resolve(1)
  type Totals = Pair<number, number>
  const cases: [string, string, () => Totals | Promise<Totals>][] = [
    ['ready', 'C1', () => exchange(client(count), server(count))],
  ]
  for (const misses of [0, 1, 4, 32]) {
    const stride = misses ? count / misses : 0
    const name = misses ? `wait-${misses}` : 'ready'
    for (const always of [false, true]) {
      cases.push([
        name,
        always ? 'always' : 'hybrid',
        () =>
          hybrid(client(count), cachedServer(count, stride, cached), always),
      ])
    }
    if (misses)
      cases.push([
        name,
        'fresh',
        () => hybrid(client(count), cachedServer(count, stride, fresh)),
      ])
  }
  cases.push([
    'wait-32',
    'generator',
    () =>
      hybrid(client(count), cachedServer(count, 1, cached, Pause.viaGenerator)),
  ])
  if (process.argv.includes('--reverse')) cases.reverse()
  for (const [path, name, run] of cases) {
    const sample = run()
    assert.equal(
      sample instanceof Promise,
      path !== 'ready' || name === 'always',
    )
    assert.deepEqual(await sample, [count, count])
    await measure(name, path, run, async (iterations) => {
      let sum = 0
      for (let i = 0; i < iterations; i++) {
        const pair = run()
        const [l, r] = pair instanceof Promise ? await pair : pair
        sum += l + r
      }
      assert.equal(sum, 2 * count * iterations)
    })
  }
}

// C4. Same demand, receipt, miss positions and pair of totals as C2.
// Keep the Yeet comparison out of the native experiments above.
if (process.argv.includes('--compare')) {
  const { scoped, right } = await import('../src/index.ts')
  const { measure } = await import('./measure.ts')

  // #region workload
  type Load = () => Promise<number>
  type Receipt = { read: number }
  function answer(n: number, delta: number): Receipt {
    return { read: n + delta }
  }
  // #endregion

  // #region callbacks
  function callbacks(count: number, stride: number, load: Load) {
    let n = 0
    let served = 0
    let miss = Math.max(1, Math.floor(stride / 2))
    function accept(receipt: Receipt) {
      n = receipt.read
    }
    function send(demand: number, delta: number, reply: (r: Receipt) => void) {
      served++
      reply(answer(demand, delta))
    }
    function burst() {
      while (served < count) {
        if (stride && served + 1 === miss) return false
        send(n, 1, accept)
      }
      return true
    }
    async function resume() {
      do {
        send(n, await load(), accept)
        miss += stride
      } while (!burst())
      return [n, served] as const
    }
    return burst() ? ([n, served] as const) : resume()
  }
  // #endregion

  // #region iterator
  function iterator(count: number, stride: number, load: Load) {
    function* requests(): Generator<number, number, Receipt> {
      let n = 0
      for (let i = 0; i < count; i++) n = (yield n).read
      return n
    }
    const peer = requests()
    let served = 0
    let miss = Math.max(1, Math.floor(stride / 2))
    let step = peer.next()
    function burst() {
      while (!step.done) {
        if (stride && served + 1 === miss) return
        served++
        step = peer.next(answer(step.value, 1))
      }
      return [step.value, served] as const
    }
    async function resume() {
      try {
        for (;;) {
          const delta = await load()
          served++
          miss += stride
          step = peer.next(answer(step.value, delta))
          const done = burst()
          if (done) return done
        }
      } finally {
        if (!step.done) peer.return(served)
      }
    }
    return burst() ?? resume()
  }
  // #endregion

  // #region promises
  async function promises(count: number, stride: number, load: Load) {
    let served = 0
    let miss = Math.max(1, Math.floor(stride / 2))
    async function request(n: number) {
      served++
      if (stride && served === miss) {
        miss += stride
        return answer(n, await load())
      }
      return answer(n, 1)
    }
    let n = 0
    for (let i = 0; i < count; i++) n = (await request(n)).read
    return [n, served] as const
  }
  // #endregion

  // #region asyncIterator
  async function asyncIterator(count: number, stride: number, load: Load) {
    async function* requests(): AsyncGenerator<number, number, Receipt> {
      let n = 0
      for (let i = 0; i < count; i++) n = (yield n).read
      return n
    }
    const peer = requests()
    let served = 0
    let miss = Math.max(1, Math.floor(stride / 2))
    let step = await peer.next()
    try {
      while (!step.done) {
        served++
        let delta = 1
        if (stride && served === miss) {
          delta = await load()
          miss += stride
        }
        step = await peer.next(answer(step.value, delta))
      }
      return [step.value, served] as const
    } finally {
      if (!step.done) await peer.return(served)
    }
  }
  // #endregion

  // #region forks
  function forks(count: number, stride: number, load: Load) {
    return scoped(async (s) => {
      let n = 0
      let served = 0
      let miss = Math.max(1, Math.floor(stride / 2))
      for (let i = 0; i < count; i++) {
        const exit = await s
          .fork(() => {
            served++
            if (stride && served === miss) {
              miss += stride
              return load().then((delta) => right(answer(n, delta)))
            }
            return right(answer(n, 1))
          })
          .join()
        if (exit._tag === 'Left') return exit
        n = exit.value.read
      }
      return right([n, served] as const)
    })
  }
  // #endregion

  // #region oneFork
  function oneFork(count: number, stride: number, load: Load) {
    return scoped((s) =>
      s.fork(() => {
        const pair = callbacks(count, stride, load)
        return pair instanceof Promise
          ? pair.then((v) => right(v))
          : right(pair)
      }),
    )
  }
  // #endregion

  // #region rendezvous
  function rendezvous(count: number, stride: number, load: Load) {
    return hybrid(client(count), cachedServer(count, stride, load))
  }
  // #endregion

  type Totals = readonly [number, number]
  type Outcome =
    | Totals
    | { _tag: 'Right'; value: Totals }
    | { _tag: 'Left'; error: unknown }
  function unwrap(outcome: Outcome) {
    if (!('_tag' in outcome)) return outcome
    if (outcome._tag === 'Left') throw outcome.error
    return outcome.value
  }
  const drivers = {
    callbacks,
    iterator,
    rendezvous,
    promises,
    asyncIterator,
    forks,
    oneFork,
  }
  const count = 32
  const shared = Promise.resolve(1)
  const cached = () => shared
  const cases: [string, string, () => Totals | Promise<Outcome>][] = []
  for (const [name, run] of Object.entries(drivers)) {
    // Unequal totals catch a swapped pair or a client ignoring its reply.
    const first = Promise.withResolvers<number>()
    const started = Promise.withResolvers<void>()
    let calls = 0
    const pending = run(6, 3, () => {
      calls++
      if (calls === 1) {
        started.resolve()
        return first.promise
      }
      return Promise.resolve(3)
    })
    await started.promise
    assert.equal(calls, 1)
    first.resolve(2)
    assert.deepEqual(unwrap(await pending), [9, 6])
    assert.equal(calls, 2)

    // The failed read must stop the exchange. A child reports a typed
    // exit, while the native drivers propagate the original rejection.
    calls = 0
    const failure = run(6, 1, () => {
      calls++
      return Promise.reject(offline)
    })
    assert.ok(failure instanceof Promise)
    if (run === forks || run === oneFork) {
      const exit = await failure
      assert.ok('_tag' in exit && exit._tag === 'Left')
      assert.ok(exit.error._tag === 'Rejected')
      assert.equal(exit.error.cause, offline)
    } else await assert.rejects(failure, (cause) => cause === offline)
    assert.equal(calls, 1)

    for (const misses of [0, 1, 32]) {
      const stride = misses ? count / misses : 0
      calls = 0
      const sample = run(count, stride, () => {
        calls++
        return shared
      })
      const sync = run === callbacks || run === iterator || run === rendezvous
      assert.equal(sample instanceof Promise, !sync || misses > 0)
      assert.deepEqual(unwrap(await sample), [count, count])
      assert.equal(calls, misses)
      cases.push([
        misses ? `wait-${misses}` : 'ready',
        name,
        () => run(count, stride, cached),
      ])
    }
  }
  console.log(
    'C4 · seven exchanges agreed on replies, miss counts and final totals',
  )
  if (process.argv.includes('--reverse')) cases.reverse()
  if (process.argv.includes('--bench')) {
    for (const [path, name, run] of cases) {
      const label = compact && name === 'rendezvous' ? 'compact' : name
      await measure(label, path, run, async (iterations) => {
        let sum = 0
        for (let i = 0; i < iterations; i++) {
          const pair = run()
          const [l, r] = unwrap(pair instanceof Promise ? await pair : pair)
          sum += l + r
        }
        assert.equal(sum, 2 * count * iterations)
      })
    }
  }
}

// C6. The Last Negative. Keep the Nightmare beside the actual ports and
// wait driver so both factories run it without a separate implementation.
const operations = process.argv.includes('--operations')
const nesting = review || process.argv.includes('--nested')
const shapesRequested =
  palette ||
  dispatch ||
  nesting ||
  operations ||
  process.argv.includes('--shapes')
const lifetime = process.argv.includes('--lifetime')
if (process.argv.includes('--nightmare') || shapesRequested || lifetime) {
  const { acquire, either, left, right, scoped } =
    await import('../src/index.ts')
  const { checkSchedules, compareSchedules, schedule } =
    await import('../src/testing.ts')

  // C8. The peer suspends synchronously, before evaluating the thunk.
  // Only the owner drives the actual async delegation. The result goes
  // back to this frame without widening next() to every possible reply.
  type Effect = Owned<unknown> | Left<unknown>
  type Request<Y extends Effect> = {
    kind: 'scope'
    run: (s: ScopeSignal) => AsyncGenerator<Y, void, unknown>
  }
  function* during<Y extends Effect, A>(
    start: (s: ScopeSignal) => AsyncIterable<Y, A, unknown> & NoInfer<Plain<A>>,
  ): Generator<Request<Y>, A, Step> {
    let answer: { value: A } | undefined
    yield {
      kind: 'scope',
      async *run(s) {
        answer = { value: yield* start(s) }
      },
    }
    if (!answer) throw new Error('Missing scope reply')
    return answer.value
  }
  type Command = Action | Left<unknown> | Request<Effect>
  type WorkOf<C> = C extends Request<infer Y> ? Y : never
  function request<Y extends Command>(step: Y): step is Request<WorkOf<Y>> & Y {
    return 'kind' in step && step.kind === 'scope'
  }
  type Plain<A> = [Extract<A, Either<unknown, unknown>>] extends [never]
    ? unknown
    : never
  const abandoned = { _tag: 'Abandoned' } as const

  // A return can itself park in a finally. Never acknowledge a message
  // during shutdown. Preserve failed finalizers as cleanup defects.
  function unwind(cursor: Iterator<Command, unknown, Step>) {
    using defects = new DisposableStack()
    for (;;) {
      const result = cursor.return?.()
      if (!result || result.done) return
      const step = result.value
      if ('kind' in step && step.kind === 'scope')
        defects.defer(() => {
          throw new Error('Cannot start a scope operation during cleanup')
        })
      if ('_tag' in step)
        defects.defer(() => {
          throw step.error
        })
    }
  }

  function refusal<Y extends Command>(
    step: Y,
  ): step is Extract<Y, Left<unknown>> {
    return '_tag' in step
  }

  // Forward the exact Left yielded by a peer. Re-delegating the generic
  // union directly here would widen its payload to unknown.
  function* publish<F extends Left<unknown>>(
    failure: F,
  ): Generator<F, never, unknown> {
    yield failure
    throw new Error('Resumed a refusal')
  }

  // A later acquire sits above these cursors on the scope stack.
  // Stop the readers at block exit while their handles are still live.
  // The scope owns cleanup failures, including a failed return() during
  // a body defect. It also covers cancellation before delivery.
  function hold<Y extends Command, A>(
    cursor: Peer<Y, A> | undefined,
    signal: ScopeSignal,
    retain = false,
  ) {
    let closed = false
    let failure: { cause: unknown } | undefined
    return {
      get peer() {
        if (!cursor) throw new Error('Closed peer')
        return cursor
      },
      signal,
      [Symbol.dispose]() {
        closed = true
        try {
          unwind(this.peer)
        } catch (cause) {
          failure = { cause }
        } finally {
          // C9. Cleanup may outlive the reader. Retain only its defect.
          if (!retain) cursor = undefined
        }
      },
      release() {
        if (!closed) unwind(this.peer)
        if (failure) throw failure.cause
      },
    }
  }

  // Keep the release callback outside meet's lexical environment.
  // Some engines keep advance's captured locals with an inline callback.
  function releaseFrame(frame: { release(): void }) {
    frame.release()
  }

  // Only the broken controls opt out of an individual guarantee.
  function driver(
    control: {
      unchecked?: boolean
      foreign?: ScopeSignal
      lateClose?: boolean
      retention?: 'original' | 'clear only'
    } = {},
  ) {
    return async function* meet<L extends Command, A, R extends Command, B>(
      first: () => Peer<L, A> & NoInfer<Plain<A>>,
      second: () => Peer<R, B> & NoInfer<Compatible<L, R> & Plain<B>>,
    ) {
      const one = yield* acquire(
        (signal) => hold(first(), signal, control.retention === 'original'),
        control.retention ? (frame) => frame.release() : releaseFrame,
      )
      using _one = control.lateClose ? undefined : one
      const two = yield* acquire(
        (signal) => hold(second(), signal, control.retention === 'original'),
        control.retention ? (frame) => frame.release() : releaseFrame,
      )
      using _two = control.lateClose ? undefined : two
      // A cached cursor gives the advance closure a second strong
      // reference after the frame has cleared its own slot.
      const a = control.retention ? { peer: one.peer } : one
      const b = control.retention ? { peer: two.peer } : two
      const s = control.foreign ?? one.signal
      s.throwIfAborted()
      let x = a.peer.next()
      if (!x.done && refusal(x.value)) return yield* publish(x.value)
      s.throwIfAborted()
      let y = b.peer.next()

      // Receiving an offer and accepting it are separate events. Inspect
      // the receiver's next suspension before returning its ticket.
      function accepted(result: IteratorResult<Command, unknown>) {
        if (control.unchecked) return true
        s.throwIfAborted()
        return result.done || !refusal(result.value)
      }

      type Rest = Pair<IteratorResult<L, A>, IteratorResult<R, B>>
      function advance(): Rest | Stop {
        for (;;) {
          s.throwIfAborted()
          const l = x.done ? undefined : x.value
          const r = y.done ? undefined : y.value
          if ((l && '_tag' in l) || (r && '_tag' in r)) return [x, y]
          if (l?.kind === 'scope' || r?.kind === 'scope') return [x, y]
          if (l?.kind === 'wait') {
            if (!l.settled) return l
            x = a.peer.next()
          } else if (r?.kind === 'wait') {
            if (!r.settled) return r
            y = b.peer.next()
          } else if (!l || !r) return [x, y]
          else {
            if (l.kind === r.kind || l.id !== r.id)
              throw new Error('No matching peer')
            if (l.kind === 'send') {
              y = b.peer.next(l)
              if (!accepted(y)) return [x, y]
              x = a.peer.next(r)
            } else {
              x = a.peer.next(r)
              if (!accepted(x)) return [x, y]
              y = b.peer.next(l)
            }
          }
        }
      }
      for (;;) {
        const start = advance()
        const [l, r] =
          start === turn || start instanceof Wait
            ? await Wait.resume<IteratorResult<L, A>, IteratorResult<R, B>>(
                undefined,
                start,
                advance,
                s,
              )
            : start
        if (!l.done && refusal(l.value)) return yield* publish(l.value)
        if (!r.done && refusal(r.value)) return yield* publish(r.value)
        if (!l.done && request(l.value)) {
          yield* l.value.run(s)
          s.throwIfAborted()
          x = a.peer.next()
        } else if (!r.done && request(r.value)) {
          yield* r.value.run(s)
          s.throwIfAborted()
          y = b.peer.next()
        } else if (!l.done || !r.done) return yield* left(abandoned)
        else return [l.value, r.value] as const
      }
    }
  }

  const meet = driver()
  const blind = driver({ unchecked: true })
  const veto = { _tag: 'Unprintable' } as const
  const bad = { _tag: 'WrongFrame' } as const
  const jam = { _tag: 'Jam' } as const
  const stop = 'lights on'
  const filmId = Symbol('negative')
  const proofId = Symbol('proof')
  const film = port<Uint8Array>()(filmId)
  const proof = port<{ frame: number }>()(proofId)
  type Mode = 'print' | 'refuse' | 'cancel' | 'leave' | 'wrong'
  type Room = {
    c: Controls
    log: string[]
    mode: Mode
    jammed: boolean
    closed: string[]
  }
  function cancel({ c, log }: Room) {
    log.push('cancel')
    c.abort(stop)
  }
  function borrow({ log }: Room) {
    const view = new Uint8Array([42])
    log.push('lend')
    return {
      view,
      [Symbol.dispose]() {
        view.buffer.transfer()
        log.push('free')
      },
    }
  }
  function* inspect(room: Room, view: Uint8Array) {
    room.log.push('inspect')
    if (room.mode === 'refuse') return yield* left(veto)
    if (room.mode === 'cancel') cancel(room)
    return view[0]!
  }
  function* verify(room: Room, frame: number) {
    room.log.push('verify')
    if (frame !== 42) return yield* left(bad)
    return frame
  }
  type Out<K extends PortId, T> = {
    send: (value: T) => Operation<On<'send', K, T>, void>
  }
  type In<K extends PortId, T> = {
    receive: () => Operation<On<'receive', K, T>, T>
  }
  type Proof = { frame: number }
  function photographer(room: Room) {
    return shoot(room, { send: film.send, receive: proof.receive })
  }
  function* shoot<F extends PortId, P extends PortId>(
    room: Room,
    camera: Out<F, Uint8Array> & In<P, Proof>,
  ) {
    {
      using negative = borrow(room)
      yield* camera.send(negative.view)
      room.log.push('accepted')
    }
    const answer = yield* camera.receive()
    return yield* verify(room, answer.frame)
  }
  async function develop(room: Room) {
    room.log.push('develop')
    // The bath cannot be stopped. Even an interrupted run owes this join.
    await room.c.gate('develop')
    room.log.push('settled')
  }
  function* bath(room: Room, view: Uint8Array) {
    const frame = yield* inspect(room, view)
    yield* new Pause(() => {
      assert.equal(view.byteLength, 0)
      return develop(room)
    })
    return frame
  }
  function printer(room: Room) {
    return processFilm(room, { receive: film.receive, send: proof.send })
  }
  function* processFilm<F extends PortId, P extends PortId>(
    room: Room,
    lab: In<F, Uint8Array> & Out<P, Proof>,
  ) {
    const view = yield* lab.receive()
    const frame = yield* bath(room, view)
    if (room.mode === 'leave') room.log.push('leave')
    else {
      yield* lab.send({ frame: room.mode === 'wrong' ? frame + 1 : frame })
      room.log.push('print')
    }
    return { developed: frame }
  }
  async function* press(room: Room) {
    return yield* acquire(() => room, {
      async release({ c, log, jammed }) {
        log.push('flush')
        await c.gate('flush')
        log.push(jammed ? 'jam' : 'close')
        return jammed ? left(jam) : right(undefined)
      },
    })
  }
  function* track<Y extends Command, A>(
    room: Room,
    name: string,
    peer: Generator<Y, A, Step>,
  ) {
    try {
      return yield* peer
    } finally {
      assert.ok(!room.log.includes('flush'))
      room.closed.push(name)
    }
  }

  function conversation(room: Room, run = meet) {
    return async function* () {
      const opened = yield* press(room)
      return yield* run(
        () => track(room, 'photographer', photographer(opened)),
        () => track(room, 'printer', printer(opened)),
      )
    }
  }

  function exchangeInScope(room: Room, run = meet) {
    return scoped(room.c.signal, conversation(room, run))
  }

  function child(room: Room) {
    return scoped(room.c.signal, (s) => s.fork(conversation(room)))
  }
  type Expected = Exit<
    typeof veto | typeof bad | typeof abandoned,
    readonly [number, { developed: number }],
    typeof jam
  >
  const checked: Same<
    Awaited<ReturnType<typeof exchangeInScope>>,
    Expected
  > = true
  assert.ok(checked)
  const nested: Same<Awaited<ReturnType<typeof child>>, Expected> = true
  assert.ok(nested)

  // Control with the same scope and typed decisions, but one author
  // writes the entire conversation and handles the missing proof.
  function ordinary(room: Room) {
    return async function* (s: ScopeSignal) {
      const opened = yield* press(room)
      let frame: number
      {
        using negative = borrow(opened)
        frame = yield* inspect(opened, negative.view)
        s.throwIfAborted()
        room.log.push('accepted')
      }
      await develop(room)
      s.throwIfAborted()
      if (room.mode === 'leave') {
        room.log.push('leave')
        return yield* left(abandoned)
      }
      const accepted = yield* verify(
        opened,
        room.mode === 'wrong' ? frame + 1 : frame,
      )
      room.log.push('print')
      return [accepted, { developed: frame }] as const
    }
  }

  const routes = {
    ordinary: (room: Room) => scoped(room.c.signal, ordinary(room)),
    ports: exchangeInScope,
    unchecked: (room: Room) => exchangeInScope(room, blind),
    ordinaryChild: (room: Room) =>
      scoped(room.c.signal, (s) => s.fork(ordinary(room))),
    child,
  }
  function night(
    route: keyof typeof routes | ((room: Room) => Promise<Expected>),
    fixed?: Mode,
  ) {
    return async (c: Controls) => {
      const mode =
        fixed ??
        (await c.choose.at('printer', {
          print: 'print',
          refuse: 'refuse',
          cancel: 'cancel',
          leave: 'leave',
          wrong: 'wrong',
        } as const))
      const jammed = fixed
        ? true
        : await c.choose.at('press', { clean: false, jam: true })
      const shutdown =
        !fixed &&
        mode !== 'cancel' &&
        (await c.choose.at('lights', { on: true, off: false }))
      const room: Room = { c, mode, jammed, log: [], closed: [] }
      const pending = shutdown
        ? c.gate('cancel').then(() => cancel(room))
        : undefined
      const run = typeof route === 'function' ? route : routes[route]
      const result = await run(room)
      if (route !== 'ordinary' && route !== 'ordinaryChild')
        assert.deepEqual(room.closed.sort(), ['photographer', 'printer'])
      room.log.push('joined')
      await pending
      return { mode, jammed, exit: result.toJSON(), log: room.log }
    }
  }

  // Negative type probes. Private waits and refusals cannot satisfy a
  // public port. Outcomes belong in the delegated channel on both peers.
  function invalid(room: Room) {
    const supply = () => photographer(room)
    const consume = () => printer(room)
    // @ts-expect-error two photographers both send the negative
    void meet(supply, supply)
    // @ts-expect-error an inspection alone cannot supply a proof
    void meet(supply, () => film.receive())
    function* hiddenRefusal() {
      yield* supply()
      return left(veto)
    }
    function* hiddenSuccess() {
      yield* consume()
      return right(1)
    }
    // @ts-expect-error a returned Left must not become successful data
    void meet(hiddenRefusal, consume)
    // @ts-expect-error the other peer cannot return a live outcome either
    void meet(supply, hiddenSuccess)
    // @ts-expect-error the release error is not an immediate refusal
    const refusal: Extract<Expected, { _tag: 'Left' }>['error'] = jam
    return refusal
  }
  assert.ok(invalid)

  // Replay three false receipts. Even a correct final exit can hide a
  // sender which already recorded acceptance or printed a bad proof.
  for (const mode of ['cancel', 'refuse', 'wrong'] as const) {
    const diff = await compareSchedules(
      night('ordinary', mode),
      night('unchecked', mode),
    )
    assert.ok(diff._tag === 'Left' && diff.error._tag === 'Violation')
    const { error, outcome, replay } = diff.error
    assert.ok(error._tag === 'Changed:log' && 'actual' in error)
    assert.deepEqual(error.actual.exit, outcome.exit)
    const extra = mode === 'wrong' ? 'print' : 'accepted'
    assert.ok(!outcome.log.includes(extra))
    const trace = [...error.actual.log]
    assert.ok(error.index !== undefined)
    assert.equal(trace.splice(error.index, 1)[0], extra)
    assert.deepEqual(trace, outcome.log)
    const repaired = await schedule(night('ports', mode), { replay })
    assert.equal(repaired._tag, 'Right')
    assert.deepEqual(repaired.value.outcome, outcome)
    console.log('Unchecked', mode, error.actual.log.join(' → '))
    console.log('Replayed', mode, outcome.log.join(' → '))
  }

  for (const [control, candidate] of [
    ['ordinary', 'ports'],
    ['ordinaryChild', 'child'],
  ] as const) {
    const audit = await checkSchedules(
      night(candidate),
      ({ mode, jammed, exit, log }) => {
        const cancelled = log.indexOf('cancel')
        const interrupted = cancelled >= 0 && cancelled < log.indexOf('flush')
        // Cancellation during the child's release still reaches the
        // waiting parent. The child's own primary was already decided.
        const parentStopped =
          candidate === 'child' &&
          cancelled >= 0 &&
          cancelled < log.indexOf('joined')
        const primary =
          interrupted || parentStopped
            ? { _tag: 'Aborted', reason: stop }
            : mode === 'refuse'
              ? veto
              : mode === 'wrong'
                ? bad
                : mode === 'leave'
                  ? abandoned
                  : undefined
        const expected = ['lend', 'inspect']
        if (mode === 'cancel') expected.push('cancel')
        if (mode === 'cancel' || mode === 'refuse') expected.push('free')
        else {
          expected.push('accepted', 'free', 'develop')
          if (interrupted) expected.push('cancel')
          expected.push('settled')
          if (!interrupted) {
            expected.push(mode === 'leave' ? 'leave' : 'verify')
            if (mode === 'print') expected.push('print')
          }
        }
        expected.push('flush', jammed ? 'jam' : 'close', 'joined')
        // Once the scope starts releasing, its primary has been decided.
        if (cancelled >= 0 && !interrupted) {
          assert.ok(
            cancelled === expected.indexOf('flush') + 1 ||
              cancelled === expected.length,
          )
          expected.splice(cancelled, 0, 'cancel')
        }
        assert.deepEqual(log, expected)
        const failures = [
          { cause: parentStopped ? { _tag: 'Rejected', cause: jam } : jam },
        ]
        const error = !jammed
          ? primary
          : primary
            ? { _tag: 'Suppressed', error: primary, suppressed: failures }
            : { _tag: 'CleanupFailed', failures }
        assert.deepEqual(
          exit,
          error
            ? { _tag: 'Left', error }
            : { _tag: 'Right', value: [42, { developed: 42 }] },
        )
        return right(undefined)
      },
    )
    assert.deepEqual(audit, right({ runs: 32 }))
    assert.deepEqual(
      await compareSchedules(night(control), night(candidate)),
      audit,
    )
    console.log(
      'C6 ·',
      audit.value.runs,
      'darkroom schedules agreed for',
      control,
      'and',
      candidate,
    )
  }

  const delta = await compareSchedules(night('ports'), night('child'))
  assert.ok(delta._tag === 'Left' && delta.error._tag === 'Violation')
  const { error, outcome, replay } = delta.error
  assert.ok(error._tag === 'Changed:exit' && 'actual' in error)
  assert.deepEqual(outcome.log, [
    'lend',
    'inspect',
    'free',
    'flush',
    'cancel',
    'close',
    'joined',
  ])
  assert.deepEqual(error.actual.log, outcome.log)
  assert.deepEqual(outcome.exit, { _tag: 'Left', error: veto })
  assert.deepEqual(error.actual.exit, {
    _tag: 'Left',
    error: { _tag: 'Aborted', reason: stop },
  })
  const parent = await schedule(night('ordinaryChild'), { replay })
  assert.equal(parent._tag, 'Right')
  assert.deepEqual(parent.value.outcome, error.actual)
  console.log('Same events, different owners', outcome.log.join(' → '))

  // Both peer finalizers fail after a refusal. One parks in a delegated
  // Left. Its outer finally still has to run before the press flushes.
  const shutter = new Error('shutter')
  const spill = { _tag: 'Spill' } as const
  const damage = await schedule(async (c) => {
    const room: Room = { c, mode: 'refuse', jammed: true, log: [], closed: [] }
    function* supply() {
      using _shutter = {
        [Symbol.dispose]() {
          room.log.push('shutter')
          throw shutter
        },
      }
      return yield* photographer(room)
    }
    function* consume() {
      try {
        try {
          return yield* printer(room)
        } finally {
          room.log.push('spill')
          yield* left(spill)
          assert.fail('Resumed a failed finalizer')
        }
      } finally {
        room.log.push('drained')
      }
    }
    const result = await scoped(c.signal, async function* () {
      yield* press(room)
      return yield* meet(supply, consume)
    })
    return { exit: result.toJSON(), log: room.log }
  })
  assert.equal(damage._tag, 'Right')
  assert.deepEqual(damage.value.outcome, {
    exit: {
      _tag: 'Left',
      error: {
        _tag: 'Suppressed',
        error: veto,
        suppressed: [
          { cause: { _tag: 'Rejected', cause: shutter } },
          { cause: { _tag: 'Rejected', cause: spill } },
          { cause: jam },
        ],
      },
    },
    log: [
      'lend',
      'inspect',
      'spill',
      'drained',
      'free',
      'shutter',
      'flush',
      'jam',
    ],
  })
  console.log(
    'Unprintable + three cleanup failures',
    damage.value.outcome.log.join(' → '),
  )

  // The pending read ignores shutdown. A late rejection with a different
  // cause must survive alongside cancellation.
  for (const cause of [stop, offline]) {
    const parent = new AbortController()
    const started = Promise.withResolvers<void>()
    const late = Promise.withResolvers<number>()
    const events: string[] = []
    function* pending() {
      try {
        const n = yield* new Pause(() => {
          started.resolve()
          return late.promise
        })
        yield* demand.send(n)
      } finally {
        events.push('closed')
      }
    }
    const result = scoped(parent.signal, async function* () {
      return yield* meet(pending, () => demand.receive())
    })
    await started.promise
    parent.abort(stop)
    await ready
    assert.deepEqual(events, [])
    late.reject(cause)
    const exit = await result
    const aborted = { _tag: 'Aborted', reason: stop }
    assert.deepEqual(exit.toJSON(), {
      _tag: 'Left',
      error:
        cause === stop
          ? aborted
          : {
              _tag: 'Suppressed',
              error: aborted,
              suppressed: [{ cause: { _tag: 'Rejected', cause: offline } }],
            },
    })
    assert.deepEqual(events, ['closed'])
  }

  // C7. All candidates run the same C6 driver, never a private scope.
  if (shapesRequested) {
    // One symbol declaration in the source, many identities at runtime.
    function anonymous<T>() {
      const id = Symbol()
      return port<T>()(id)
    }

    // A literal distinguishes equal payloads at different named ports.
    // The enclosing object ensures two evaluations still compare by identity.
    function named<T>() {
      return function <const K extends string>(
        key: K & (string extends K ? never : unknown),
      ) {
        return port<T>()(Object.freeze({ key }))
      }
    }

    // Calling offers, delegation receives. Each pull needs its own ticket.
    function channel<T>() {
      return function <const K extends string>(
        key: K & (string extends K ? never : unknown),
      ) {
        const { send, receive } = named<T>()<K>(key)
        return Object.freeze(
          Object.assign(send, { [Symbol.iterator]: receive }),
        )
      }
    }

    // The continuation must work for every identity chosen by the binder.
    // Nested calls therefore get unrelated types even for identical payloads.
    type Key<K extends symbol> = { readonly key: K }
    function wire<T>() {
      return function <R>(
        use: <K extends symbol>(out: Out<Key<K>, T>, input: In<Key<K>, T>) => R,
      ) {
        const key = Symbol()
        const p = port<T>()(Object.freeze({ key }))
        return use(
          Object.freeze({ send: p.send }),
          Object.freeze({ receive: p.receive }),
        )
      }
    }

    const untitled = anonymous<Uint8Array>()
    const exposure = anonymous<Proof>()
    const negative = named<Uint8Array>()('negative')
    const positive = named<Proof>()('proof')
    const offer = channel<Uint8Array>()('negative')
    const reply = channel<Proof>()('proof')

    function* sendNegative(room: Room) {
      using page = borrow(room)
      yield* offer(page.view)
      room.log.push('accepted')
    }
    function* camera(room: Room) {
      yield* sendNegative(room)
      const answer = yield* reply
      return yield* verify(room, answer.frame)
    }
    function* lab(room: Room) {
      const view = yield* offer
      const frame = yield* bath(room, view)
      if (room.mode === 'leave') room.log.push('leave')
      else {
        yield* reply({ frame: room.mode === 'wrong' ? frame + 1 : frame })
        room.log.push('print')
      }
      return { developed: frame }
    }

    function methods(room: Room) {
      return meet(
        () =>
          track(
            room,
            'photographer',
            shoot(room, { send: negative.send, receive: positive.receive }),
          ),
        () =>
          track(
            room,
            'printer',
            processFilm(room, {
              receive: negative.receive,
              send: positive.send,
            }),
          ),
      )
    }
    function bare(room: Room) {
      return meet(
        () =>
          track(
            room,
            'photographer',
            shoot(room, { send: untitled.send, receive: exposure.receive }),
          ),
        () =>
          track(
            room,
            'printer',
            processFilm(room, {
              receive: untitled.receive,
              send: exposure.send,
            }),
          ),
      )
    }
    function callable(room: Room) {
      return meet(
        () => track(room, 'photographer', camera(room)),
        () => track(room, 'printer', lab(room)),
      )
    }
    function bound(room: Room) {
      return wire<Uint8Array>()((sendFilm, getFilm) =>
        wire<Proof>()((sendProof, getProof) =>
          meet(
            () =>
              track(
                room,
                'photographer',
                shoot(room, { ...sendFilm, ...getProof }),
              ),
            () =>
              track(
                room,
                'printer',
                processFilm(room, { ...getFilm, ...sendProof }),
              ),
          ),
        ),
      )
    }

    // Package a pair of opposite wires into two role-specific objects.
    // The pair is built once outside the peers. Each gets only its half.
    type Side<X, Y, A extends symbol, B extends symbol> = Out<Key<A>, X> &
      In<Key<B>, Y>
    function dialogue<X, Y>() {
      return function <R>(
        play: <A extends symbol, B extends symbol>(
          first: Side<X, Y, A, B>,
          second: Side<Y, X, B, A>,
        ) => R,
      ) {
        return wire<X>()((send, take) =>
          wire<Y>()((reply, read) =>
            play(
              Object.freeze({ ...send, ...read }),
              Object.freeze({ ...reply, ...take }),
            ),
          ),
        )
      }
    }

    const exchangeProof = dialogue<Uint8Array, Proof>()
    function roles(room: Room) {
      return exchangeProof((camera, lab) =>
        meet(
          () => track(room, 'photographer', shoot(room, camera)),
          () => track(room, 'printer', processFilm(room, lab)),
        ),
      )
    }

    const shapes = { bare, methods, callable, bound, roles }
    const signatures: {
      [K in keyof typeof shapes]: Same<
        ReturnType<(typeof shapes)[K]>,
        ReturnType<typeof methods>
      >
    } = { bare: true, methods: true, callable: true, bound: true, roles: true }
    assert.deepEqual(Object.keys(signatures), Object.keys(shapes))
    for (const [name, pair] of Object.entries(shapes)) {
      function visit(room: Room) {
        return async function* () {
          const opened = yield* press(room)
          return yield* pair(opened)
        }
      }
      const direct = (room: Room) => scoped(room.c.signal, visit(room))
      const fork = (room: Room) =>
        scoped(room.c.signal, (s) => s.fork(visit(room)))
      const exact: Same<Awaited<ReturnType<typeof direct>>, Expected> = true
      const nested: Same<Awaited<ReturnType<typeof fork>>, Expected> = true
      assert.ok(exact)
      assert.ok(nested)
      assert.deepEqual(
        await compareSchedules(night('ordinary'), night(direct)),
        right({ runs: 32 }),
      )
      assert.deepEqual(
        await compareSchedules(night('ordinaryChild'), night(fork)),
        right({ runs: 32 }),
      )
      console.log('C7', name, 'matched both owners')
    }

    // Same payload, different wire. An anonymous factory has one
    // declaration site. Its symbol type does not identify a call site.
    const red = anonymous<number>()
    const blue = anonymous<number>()
    const same: Same<typeof red, typeof blue> = true
    assert.ok(same)
    const crossed = await scoped(async function* () {
      return yield* meet(
        () => red.send(1),
        () => blue.receive(),
      )
    })
    function assertMismatch(result: Exit<unknown, unknown>) {
      assert.ok(result._tag === 'Left')
      assert.deepEqual(result.error, {
        _tag: 'Rejected',
        cause: new Error('No matching peer'),
      })
    }
    assertMismatch(crossed)
    // Literal labels help within one vocabulary. Reusing the same label
    // in two independent instances still needs the runtime identity check.
    const tray = named<number>()('tray')
    const copy = named<number>()('tray')
    const bin = named<number>()('bin')
    assertMismatch(
      await scoped(async function* () {
        return yield* meet(
          () => tray.send(1),
          () => copy.receive(),
        )
      }),
    )

    function* rejectedShapes() {
      void meet(
        () => tray.send(1),
        // @ts-expect-error equal payloads cannot make tray and bin dual
        () => bin.receive(),
      )
      const dynamic: string = 'tray'
      // @ts-expect-error a widened label cannot distinguish two ports
      named<number>()(dynamic)
      // @ts-expect-error a wider annotation must not erase a port identity
      const erased: Out<{ readonly key: string }, number> = tray
      // @ts-expect-error calling a port sends its own specific payload
      yield* reply(new Uint8Array())
      // @ts-expect-error sending has no value
      const n: number = yield* reply({ frame: 42 })
      // @ts-expect-error returning a typed endpoint would erase its fresh identity
      wire<number>()((out) => out)
      const connect = dialogue<number, number>()
      connect((camera, lab) => {
        connect((_, otherLab) => {
          void meet(
            () => camera.send(1),
            // @ts-expect-error a matching role in another conversation cannot answer
            () => otherLab.receive(),
          )
        })
        void meet(
          () => camera.send(1),
          // @ts-expect-error a single role cannot be its own partner
          () => camera.receive(),
        )
        void meet(
          () => camera.send(1),
          // @ts-expect-error same types and different roles still need a receiver
          () => lab.send(1),
        )
      })
      return [erased, n]
    }
    close(rejectedShapes())

    const rewire = wire<number>()
    const paired = rewire((give, take) =>
      rewire((other, receive) => {
        assert.ok(Object.isFrozen(give))
        assert.ok(!('send' in take) && !('receive' in give))
        function* crossedWires() {
          // @ts-expect-error a sender has no receive capability
          yield* give.receive()
          void meet(
            () => give.send(1),
            // @ts-expect-error the opposite endpoint belongs to the second wire
            () => receive.receive(),
          )
          void meet(
            () => other.send(1),
            // @ts-expect-error crossing in the other direction is also rejected
            () => take.receive(),
          )
          // @ts-expect-error even a structural annotation cannot hide the key
          const erased: Out<{ readonly key: symbol }, number> = give
          return erased
        }
        close(crossedWires())
        return meet(
          () => give.send(42),
          () => take.receive(),
        )
      }),
    )
    const connected = await scoped(async function* () {
      return yield* paired
    })
    assert.deepEqual(connected, right([undefined, 42]))

    // With equal payloads, only the direction and the wire distinguish
    // a request from its answer. Construct the pair before choosing an owner.
    const increment = dialogue<number, number>()((client, server) =>
      meet(
        function* () {
          yield* client.send(40)
          return yield* client.receive()
        },
        function* () {
          const n = yield* server.receive()
          yield* server.send(n + 2)
          return n
        },
      ),
    )
    const incremented = await scoped(async function* () {
      return yield* increment
    })
    assert.deepEqual(incremented, right([42, 40]))

    // The callable object is also an ordinary iterable. Plain JS can
    // accidentally pull a ticket outside the driver without a reply.
    const pull = reply[Symbol.iterator]()
    const other = reply[Symbol.iterator]()
    assert.notEqual(park(pull), park(other))
    close(pull)
    close(other)
    assert.throws(() => Array.from(reply), /Foreign offer/)

    // The callback must decide in this turn. Returning a promise inside
    // Right would let the sender continue before a decision was ready.
    function deliver<A, E = never>(
      owner: ScopeSignal,
      inspect: () => Either<E, A> &
        NoInfer<
          [
            Extract<A, PromiseLike<unknown> | Either<unknown, unknown>>,
          ] extends [never]
            ? unknown
            : never
        >,
      acknowledge: (answer: NoInfer<A>) => undefined,
    ) {
      owner.throwIfAborted()
      const result = inspect()
      if (result._tag === 'Right') {
        owner.throwIfAborted()
        acknowledge(result.value)
      }
      return result
    }

    // A race loser has a stopped child signal while its parent is live.
    // The old signature allowed the caller to supply that live signal.
    async function race(wrong: boolean, callback = false) {
      const parked = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<number>()
      const log: string[] = []
      function* sender() {
        try {
          const value = yield* new Pause(() => {
            log.push('park')
            parked.resolve()
            return resume.promise
          })
          yield* red.send(value)
          log.push('ack')
        } finally {
          log.push('closed')
        }
      }
      function* receiver() {
        const value = yield* red.receive()
        log.push(`read ${value}`)
        return value
      }
      const result = await scoped((parent) =>
        parent.forkRace([
          async function* (loser: ScopeSignal) {
            loser.addEventListener(
              'abort',
              () => {
                log.push('stop')
                assert.equal(parent.aborted, false)
                resume.resolve(42)
              },
              { once: true },
            )
            if (callback) {
              try {
                log.push('park')
                parked.resolve()
                const n = await resume.promise
                return yield* deliver(
                  wrong ? parent : loser,
                  () => {
                    log.push(`read ${n}`)
                    return right(n)
                  },
                  () => {
                    log.push('ack')
                  },
                )
              } finally {
                log.push('closed')
              }
            }
            const start = wrong ? driver({ foreign: parent }) : meet
            return yield* start(sender, receiver)
          },
          async () => {
            await parked.promise
            return right('winner')
          },
        ]),
      )
      assert.deepEqual(result, right('winner'))
      return log
    }
    const leaked = await race(true)
    const owned = await race(false)
    assert.deepEqual(leaked, ['park', 'stop', 'read 42', 'ack', 'closed'])
    assert.deepEqual(owned, ['park', 'stop', 'closed'])
    console.log('Parent signal', leaked.join(' → '))
    console.log('Owner signal', owned.join(' → '))

    // C12. The Last Connection. Each operator owns an interruptible
    // stream of bulletins and a synchronous inbox. Neither sees the
    // other operator, the other timetable or a shared routing table.
    if (dispatch) {
      const railFault = { _tag: 'TrackClosed' } as const
      const seaFault = { _tag: 'PortClosed' } as const
      const railJam = { _tag: 'LogFull' } as const
      const seaJam = { _tag: 'LogWet' } as const
      type Incident =
        | 'clear'
        | 'rail'
        | 'sea'
        | 'stop rail'
        | 'stop sea'
        | 'pull rail'
        | 'pull sea'
        | 'lost'
        | 'blackout'
      type Air = Pick<Controls, 'signal' | 'abort' | 'gate'>
      type Packet = Uint8Array | 'over' | 'quiet'
      type Station<E, A> = {
        send: Generator<Packet | (() => Promise<void>), void>
        hear: (bytes: Uint8Array) => Either<E, void>
        result: () => A
      }
      function radio(c: Air, log: string[], name: string, fault: Incident) {
        return {
          async load(this: void) {
            log.push(`load ${name}`)
            await c.gate(`load ${name}`)
            log.push(`loaded ${name}`)
            if (fault === 'blackout') throw 'blackout'
          },
          *announce(stop: number, minute: number) {
            const bytes = new Uint8Array([stop, minute])
            const label = `${name} ${stop}@${minute}`
            log.push(`lend ${label}`)
            try {
              if (fault === `pull ${name}` && (stop === 3 || stop === 4)) {
                log.push('stop')
                c.abort('storm')
              }
              yield bytes
              log.push(`ack ${label}`)
            } finally {
              bytes.buffer.transfer()
              log.push(`free ${label}`)
            }
          },
          read(bytes: Uint8Array) {
            assert.equal(bytes.byteLength, 2)
            log.push(`read ${name} ${bytes[0]}@${bytes[1]}`)
            if (
              fault === `stop ${name}` &&
              bytes[0] === (name === 'rail' ? 4 : 3)
            ) {
              log.push('stop')
              c.abort('storm')
            }
            return [bytes[0]!, bytes[1]!] as const
          },
        }
      }
      type Radio = ReturnType<typeof radio>

      // A rail planner propagates improvements along fixed-duration
      // tracks, one announcement per turn. Its queue of pending journeys
      // survives a whole burst of incoming sailings.
      function railway(r: Radio, closed: boolean, express: boolean) {
        const tracks = [
          [0, 1, express ? 5 : 8],
          [0, 3, 24],
          [2, 3, 3],
          [4, 5, 2],
          [5, 1, 1],
          [5, 6, 1],
        ] as const
        const arrivals = new Float64Array(7).fill(Infinity)
        arrivals[0] = 0
        const pending = [0]
        function improve(i: number, t: number) {
          if (t >= arrivals[i]!) return false
          arrivals[i] = t
          pending.push(i)
          return true
        }
        function* trains() {
          for (;;) {
            while (pending.length) {
              const from = pending.shift()!
              for (const [a, b, duration] of tracks) {
                if (a === from && improve(b, arrivals[a]! + duration)) {
                  if (from === 0 && b === 3) yield r.load
                  yield* r.announce(b, arrivals[b]!)
                  yield 'over' as const
                }
              }
            }
            yield 'quiet' as const
          }
        }
        return {
          send: trains(),
          hear(bytes: Uint8Array) {
            const [i, t] = r.read(bytes)
            if (closed && i === 4) return left(railFault)
            improve(i, t)
            return right(undefined)
          },
          result: () => arrivals[6]!,
        }
      }

      // The harbour has its own evacuees and scans a departure board.
      // Send every newly reachable sailing together. A late arrival
      // misses the fast boat and can change the whole downstream route.
      function harbour(
        r: Radio,
        closed: boolean,
        lost: boolean,
        tide: number,
        arrival: number,
      ) {
        const board = [
          [1, tide, 2, 9],
          [3, 13, 4, 15],
          [1, 21, 2, 26],
          [3, 25, 4, 30],
        ] as const
        const best = new Map<number, number>([[2, arrival]])
        function* ferries() {
          yield* r.announce(2, arrival)
          yield r.load
          let busy = true
          for (;;) {
            for (const [pier, leave, dest, dock] of board) {
              if (
                (best.get(pier) ?? Infinity) > leave ||
                (best.get(dest) ?? Infinity) <= dock
              )
                continue
              best.set(dest, dock)
              yield* r.announce(dest, dock)
              busy = true
            }
            if (lost) return
            yield busy ? ('over' as const) : ('quiet' as const)
            busy = false
          }
        }
        return {
          send: ferries(),
          hear(bytes: Uint8Array) {
            const [pier, time] = r.read(bytes)
            if (closed && pier === 3) return left(seaFault)
            best.set(pier, Math.min(time, best.get(pier) ?? Infinity))
            return right(undefined)
          },
          result: () => ({ pier: best.get(4) }),
        }
      }

      // No port can decide who gets the frequency. The licence gives
      // one side the first burst. Two consecutive empty bursts end it.
      const frequency = dialogue<Packet, Packet>()
      function* transmit<E, A, X extends symbol, Y extends symbol>(
        local: Station<E, A>,
        link: Side<Packet, Packet, X, Y>,
        speaking: boolean,
        early = false,
      ) {
        let quiet = false
        using _sender = local.send
        for (;;) {
          let packet: Packet
          if (speaking) {
            const next = local.send.next()
            if (next.done) return local.result()
            if (typeof next.value === 'function') {
              yield* new Pause(next.value)
              continue
            }
            packet = next.value
            yield* link.send(packet)
          } else {
            packet = yield* link.receive()
            if (typeof packet !== 'string') {
              const decision = local.hear(packet)
              if (decision._tag === 'Left') return yield* decision
            }
          }
          if (typeof packet !== 'string') continue
          if ((early || quiet) && packet === 'quiet') return local.result()
          quiet = packet === 'quiet'
          speaking = !speaking
        }
      }

      // Delete both ports. Advancing a suspended generator IS the
      // receipt. A refused or interrupted loan only gets return().
      async function* switchboard<E, F, A, B>(
        s: ScopeSignal,
        a: Station<E, A>,
        b: Station<F, B>,
        first: boolean,
        route: 'early' | 'ordinary' | 'unchecked pull',
      ) {
        using _a = a.send
        using _b = b.send
        let quiet = false
        for (;;) {
          const speaker = first ? a : b
          const listener = first ? b : a
          s.throwIfAborted()
          const next = speaker.send.next()
          // next() runs the operator's code, including a possible stop.
          if (route !== 'unchecked pull') s.throwIfAborted()
          if (next.done) return yield* left(abandoned)
          const packet = next.value
          if (typeof packet === 'function') await packet()
          else if (typeof packet === 'string') {
            if ((route === 'early' || quiet) && packet === 'quiet')
              return [a.result(), b.result()] as const
            quiet = packet === 'quiet'
            first = !first
          } else {
            const decision = listener.hear(packet)
            if (decision._tag === 'Left') return yield* decision
          }
        }
      }
      type Route =
        | 'paired'
        | 'ordinary'
        | 'early'
        | 'early paired'
        | 'unchecked pull'
        | 'unlicensed'
        | 'blind'
      function dispatchers(
        c: Air,
        route: Route,
        log: string[],
        first: boolean,
        fault: Incident,
        broken: boolean,
        express = true,
        tide = 6,
        arrival = 28,
      ) {
        function open<E extends { _tag: string }>(name: string, failure: E) {
          return acquire(() => radio(c, log, name, fault), {
            async release() {
              log.push(`flush ${name}`)
              await c.gate(`flush ${name}`)
              log.push(broken ? failure._tag : `close ${name}`)
              return broken ? left(failure) : right(undefined)
            },
          })
        }
        return scoped(c.signal, async function* (s) {
          const a = railway(
            yield* open('rail', railJam),
            fault === 'rail',
            express,
          )
          const b = harbour(
            yield* open('sea', seaJam),
            fault === 'sea',
            fault === 'lost',
            tide,
            arrival,
          )
          if (
            route === 'ordinary' ||
            route === 'early' ||
            route === 'unchecked pull'
          )
            return yield* switchboard(s, a, b, first, route)
          const run = route === 'blind' ? blind : meet
          return yield* frequency((x, y) =>
            run(
              () => transmit(a, x, first, route === 'early paired'),
              () =>
                transmit(
                  b,
                  y,
                  route === 'unlicensed' ? first : !first,
                  route === 'early paired',
                ),
            ),
          )
        })
      }
      const exact: Same<
        Awaited<ReturnType<typeof dispatchers>>,
        Exit<
          typeof abandoned | typeof railFault | typeof seaFault,
          readonly [number, { pier: number | undefined }],
          typeof railJam | typeof seaJam
        >
      > = true
      assert.ok(exact)
      const air: Air = {
        signal: new AbortController().signal,
        abort: () => assert.fail('unexpected stop'),
        gate: () => ready,
      }
      for (const first of [true, false]) {
        const log: string[] = []
        const mismatch = await dispatchers(
          air,
          'unlicensed',
          log,
          first,
          'clear',
          false,
        )
        assert.ok(
          mismatch._tag === 'Left' && mismatch.error._tag === 'Rejected',
        )
        assert.match(String(mismatch.error.cause), /No matching peer/)
        assert.equal(
          log.filter((x) => x.startsWith('free')).length,
          first ? 2 : 0,
        )
        assert.ok(!log.some((x) => x.startsWith('ack')))
        console.log('C12', first ? 'collision' : 'silence', log.join(' → '))
        for (const express of [true, false])
          for (const tide of [4, 6, 8])
            for (const arrival of [7, 28]) {
              const expected =
                arrival === 7 || (express ? 5 : 8) <= tide
                  ? [18, { pier: 15 }]
                  : [33, { pier: 30 }]
              const trace: string[] = []
              for (const route of ['ordinary', 'paired'] as const) {
                const events: string[] = []
                const result = await dispatchers(
                  air,
                  route,
                  events,
                  first,
                  'clear',
                  false,
                  express,
                  tide,
                  arrival,
                )
                assert.deepEqual(result, right(expected))
                if (route === 'ordinary') trace.push(...events)
                else assert.deepEqual(events, trace)
              }
              if (express && tide === 6 && arrival === 28) {
                console.log(
                  'C12',
                  first ? 'rail first' : 'sea first',
                  trace
                    .filter((line) => line.startsWith('ack '))
                    .map((line) => line.slice(4))
                    .join(' → '),
                )
                for (const route of ['early', 'early paired'] as const) {
                  const early = await dispatchers(
                    air,
                    route,
                    [],
                    first,
                    'clear',
                    false,
                  )
                  assert.deepEqual(early, right([Infinity, { pier: 15 }]))
                }
              }
            }
      }

      // Both the port and the loop require a synchronous decision.
      function mismatched(
        rail: ReturnType<typeof railway>,
        sea: ReturnType<typeof harbour>,
        s: ScopeSignal,
      ) {
        const late = {
          ...sea,
          hear: async (bytes: Uint8Array) => sea.hear(bytes),
        }
        // @ts-expect-error a pending decision cannot be a receipt
        void switchboard(s, rail, late, true, 'ordinary')
        frequency((a, b) => {
          // @ts-expect-error the sender would detach during inspection
          void transmit(late, b, false)
          void meet(
            () => transmit(rail, a, true),
            // @ts-expect-error identical packets, wrong half of the radio
            () => transmit(sea, a, false),
          )
        })
      }
      assert.ok(mismatched)

      function storm(route: Route, fixed?: Incident) {
        return async (c: Controls) => {
          const first = await c.choose.at('licence', { rail: true, sea: false })
          const fault =
            fixed ??
            (await c.choose.at('incident', {
              clear: 'clear',
              rail: 'rail',
              sea: 'sea',
              lost: 'lost',
              railStop: 'stop rail',
              seaStop: 'stop sea',
              railPull: 'pull rail',
              seaPull: 'pull sea',
              blackout: 'blackout',
            } as const))
          const broken =
            fixed !== undefined ||
            (await c.choose.at('logs', { dry: false, wet: true }))
          const log: string[] = []
          const cancel =
            !fixed &&
            fault === 'clear' &&
            (await c.choose.at('weather', { clear: false, storm: true }))
              ? c.gate('stop').then(() => {
                  log.push('stop')
                  c.abort('storm')
                })
              : undefined
          const exit = await dispatchers(c, route, log, first, fault, broken)
          log.push('joined')
          await cancel
          return { first, fault, broken, log, exit: exit.toJSON() }
        }
      }
      const audit = await checkSchedules(
        storm('paired'),
        ({ log, exit, fault, broken, first }) => {
          const stop = log.indexOf('stop')
          const flush = log.indexOf('flush sea')
          const interrupted = stop >= 0 && stop < flush
          assert.deepEqual(
            log.slice(flush).filter((x) => x !== 'stop'),
            [
              'flush sea',
              broken ? 'LogWet' : 'close sea',
              'flush rail',
              broken ? 'LogFull' : 'close rail',
              'joined',
            ],
          )
          const traffic = log.slice(0, flush)
          assert.equal(traffic[0], first ? 'lend rail 1@5' : 'lend sea 2@28')
          if (interrupted)
            assert.ok(
              traffic
                .slice(stop + 1)
                .every((x) => x.startsWith('loaded ') || x.startsWith('free ')),
            )
          for (const name of ['rail', 'sea']) {
            assert.equal(
              traffic.includes(`load ${name}`),
              traffic.includes(`loaded ${name}`),
            )
          }
          const loans = traffic
            .filter((x) => x.startsWith('lend '))
            .map((x) => x.slice(5))
          const ack = traffic
            .filter((x) => x.startsWith('ack '))
            .map((x) => x.slice(4))
          assert.deepEqual(
            traffic.filter((x) => x.startsWith('free ')).map((x) => x.slice(5)),
            loans,
          )
          const pulling = fault === 'pull rail' || fault === 'pull sea'
          const withheld =
            pulling || ['rail', 'sea', 'stop rail', 'stop sea'].includes(fault)
          assert.deepEqual(ack, withheld ? loans.slice(0, -1) : loans)
          if (withheld)
            assert.equal(
              loans.at(-1),
              fault.endsWith('rail') !== pulling ? 'sea 4@30' : 'rail 3@24',
            )
          for (const label of loans) {
            const i = traffic.indexOf(`lend ${label}`)
            const [name, arrival] = label.split(' ')
            if (pulling && label === loans.at(-1)) {
              assert.deepEqual(traffic.slice(i + 1), ['stop', `free ${label}`])
              continue
            }
            assert.equal(
              traffic[i + 1],
              `read ${name === 'rail' ? 'sea' : 'rail'} ${arrival}`,
            )
            if (ack.includes(label))
              assert.deepEqual(traffic.slice(i + 2, i + 4), [
                `ack ${label}`,
                `free ${label}`,
              ])
          }
          const primary = interrupted
            ? { _tag: 'Aborted', reason: 'storm' }
            : fault === 'rail'
              ? railFault
              : fault === 'sea'
                ? seaFault
                : fault === 'blackout'
                  ? { _tag: 'Rejected', cause: 'blackout' }
                  : fault === 'lost'
                    ? abandoned
                    : undefined
          const failures = [{ cause: railJam }, { cause: seaJam }]
          const error = !broken
            ? primary
            : primary
              ? { _tag: 'Suppressed', error: primary, suppressed: failures }
              : { _tag: 'CleanupFailed', failures }
          assert.deepEqual(
            exit,
            error
              ? { _tag: 'Left', error }
              : { _tag: 'Right', value: [18, { pier: 15 }] },
          )
          return right(undefined)
        },
      )
      assert.deepEqual(audit, right({ runs: 56 }))
      console.log(
        'C12 ·',
        audit.value.runs,
        'radio schedules and 24 timetables agreed',
      )
      assert.deepEqual(
        await compareSchedules(storm('ordinary'), storm('paired')),
        audit,
      )
      for (const mode of [
        'rail',
        'sea',
        'stop rail',
        'stop sea',
        'pull rail',
        'pull sea',
      ] as const) {
        const pulling = mode.startsWith('pull')
        const diff = await compareSchedules(
          storm(pulling ? 'paired' : 'ordinary', mode),
          storm(pulling ? 'unchecked pull' : 'blind', mode),
        )
        assert.ok(diff._tag === 'Left' && diff.error._tag === 'Violation')
        const { error, outcome, replay } = diff.error
        assert.ok(
          error._tag === 'Changed:log' &&
            'actual' in error &&
            error.index !== undefined,
        )
        assert.deepEqual(error.actual.exit, outcome.exit)
        const trace = [...error.actual.log]
        const extra = trace.splice(error.index, 1)
        assert.deepEqual(extra, [
          pulling
            ? mode === 'pull rail'
              ? 'read sea 3@24'
              : 'read rail 4@30'
            : mode.endsWith('rail')
              ? 'ack sea 4@30'
              : 'ack rail 3@24',
        ])
        assert.deepEqual(trace, outcome.log)
        const repaired = await schedule(
          storm(pulling ? 'ordinary' : 'paired', mode),
          { replay },
        )
        console.log('C12', mode, 'prevented', extra[0])
        assert.equal(repaired._tag, 'Right')
        assert.deepEqual(repaired.value.outcome, outcome)
      }

      if (process.argv.includes('--bench')) {
        const { measure } = await import('./measure.ts')
        const routes: Route[] = ['ordinary', 'paired']
        if (process.argv.includes('--reverse')) routes.reverse()
        for (const route of routes) {
          const run = () => dispatchers(air, route, [], true, 'clear', false)
          await measure(route, 'dispatch', run, async (iterations) => {
            let sum = 0
            for (let i = 0; i < iterations; i++) {
              const result = await run()
              if (result._tag === 'Left') throw result.error
              sum += result.value[0] + result.value[1].pier!
            }
            assert.equal(sum, 33 * iterations)
          })
        }
      }
    }

    // C13. The Map Without Colours. The printer must borrow the map
    // through a reverse loan. Both buffers are detached on release.
    if (palette) {
      const missing = { _tag: 'MissingColour' } as const
      const damaged = { _tag: 'BadTile' } as const
      type Fault =
        | 'clear'
        | 'missing'
        | 'damaged'
        | 'leave'
        | 'stop'
        | 'offline'
        | 'queued'
      type Route =
        | 'call'
        | 'paired'
        | 'short tile'
        | 'short slot'
        | 'split'
        | 'lender'
      type Desk = Pick<Controls, 'signal' | 'gate' | 'abort'>
      const atlas = dialogue<Uint8Array, Uint8Array | 'printed'>()
      function render(
        c: Desk,
        route: Route,
        fault: Fault,
        stuck: boolean,
        log: string[],
      ) {
        function lend(name: string, ...data: number[]) {
          const view = new Uint8Array(data)
          log.push(`lend ${name}`)
          return {
            view,
            [Symbol.dispose]() {
              if (view.buffer.detached) return
              view.buffer.transfer()
              log.push(`free ${name}`)
            },
          }
        }

        // The cartographer has the palette. The printer lends a two-byte
        // request, leaving room for the reply. Read it AFTER the wait.
        async function fill(s: ScopeSignal, slot: Uint8Array) {
          log.push('lookup')
          await c.gate('palette')
          log.push('settled')
          s.throwIfAborted()
          if (fault === 'offline') throw 'offline'
          if (!slot.length) throw 'lost slot'
          const id = slot[0]!
          const colour = [0, 10, 20][id]
          if (colour === undefined) return left(missing)
          slot[1] = colour
          log.push(`filled ${id}`)
          if (fault === 'stop' && id === 2) {
            log.push('stop')
            c.abort('power')
          }
          return right(undefined)
        }
        // Only the printer knows which indices it needs. It can ask
        // again, or use a cached colour. A final pass needs the original.
        function printer(tile: Uint8Array) {
          const inks = new Map<number, number>()
          return {
            *requests() {
              for (const [offset, id] of tile.entries()) {
                if (inks.has(id)) continue
                using slot = lend('slot', id, 0)
                try {
                  yield slot
                  if (!slot.view.length) throw 'lost slot'
                  log.push(`take ${id}`)
                  inks.set(id, slot.view[1]!)
                } finally {
                  // The last reader records the unfinished pixel on unwind.
                  if (!inks.has(id)) log.push(`pending ${tile[offset]}`)
                }
                if (!tile.length) throw 'lost tile'
              }
            },
            print() {
              const pixels = Array.from(tile, (id) => inks.get(id)!)
              log.push(`proof ${pixels.join(',')}`)
              if (pixels.reduce((a, b) => a + b, 0) !== 40) return left(damaged)
              log.push('print')
              if (fault === 'queued')
                queueMicrotask(() => {
                  log.push('stop')
                  c.abort('power')
                })
              return right(pixels)
            },
          }
        }
        function sheet() {
          return lend(
            'tile',
            1,
            fault === 'missing' ? 8 : 2,
            fault === 'damaged' ? 2 : 1,
          )
        }

        // Ordinary control. The reverse transfer is a callback. Returning
        // successfully ends the loan. No other party can advance a cursor.
        async function* prepare(
          s: ScopeSignal,
          tile: Uint8Array,
          lookup: (slot: Uint8Array) => ReturnType<typeof fill>,
        ) {
          const press = printer(tile)
          for (const slot of press.requests()) {
            const reply = await lookup(slot.view)
            if (reply._tag === 'Left') return yield* reply
            s.throwIfAborted()
            if (fault === 'leave') return yield* left(abandoned)
          }
          return press
        }
        async function* direct(s: ScopeSignal, tile: ReturnType<typeof sheet>) {
          const job = yield* prepare(s, tile.view, (slot) => fill(s, slot))
          s.throwIfAborted()
          const proof = job.print()
          if (proof._tag === 'Left') return yield* proof
          const pixels = route === 'split' ? yield* proof : proof.value
          s.throwIfAborted()
          log.push('accepted')
          return [tile.view.length, pixels] as const
        }

        // A send returns at the other side's next suspension. Keep
        // each loan across a separate, explicit completion message.
        function paired(s: ScopeSignal, tile: ReturnType<typeof sheet>) {
          return atlas((source, press) =>
            wire<'filled'>()((reply, read) =>
              meet(
                function* () {
                  using _local = route === 'lender' ? tile : undefined
                  {
                    using _early = route === 'short tile' ? tile : undefined
                    yield* source.send(tile.view)
                  }
                  for (;;) {
                    const request = yield* source.receive()
                    if (request === 'printed') break
                    const result = yield* new Pause(() => fill(s, request))
                    if (result._tag === 'Left') return yield* result
                    yield* reply.send('filled')
                  }
                  log.push('accepted')
                  return tile.view.length
                },
                function* () {
                  const job = printer(yield* press.receive())
                  for (const slot of job.requests()) {
                    yield* press.send(slot.view)
                    if (route === 'short slot') slot[Symbol.dispose]()
                    yield* read.receive()
                    if (fault === 'leave') return []
                  }
                  const proof = job.print()
                  if (proof._tag === 'Left') return yield* proof
                  yield* press.send('printed')
                  return proof.value
                },
              ),
            ),
          )
        }
        return scoped(c.signal, async function* (s) {
          // A throw can unwind the source before the printer. Place the
          // owner outside both so the printer can still record its pixel.
          const tile = yield* acquire(sheet, {
            async release(loan) {
              loan[Symbol.dispose]()
              log.push('flush')
              await c.gate('flush')
              log.push(stuck ? 'jam' : 'close')
              return stuck ? left(jam) : right(undefined)
            },
          })
          return route === 'call' || route === 'split'
            ? yield* direct(s, tile)
            : yield* paired(s, tile)
        })
      }
      const exact: Same<
        Awaited<ReturnType<typeof render>>,
        Exit<
          typeof missing | typeof damaged | typeof abandoned,
          readonly [number, number[]],
          typeof jam
        >
      > = true
      assert.ok(exact)
      const desk: Desk = {
        signal: new AbortController().signal,
        gate: () => ready,
        abort: () => assert.fail('unexpected abort'),
      }
      for (const route of ['short slot', 'short tile'] as const) {
        const log: string[] = []
        const slot = route === 'short slot'
        const result = await render(desk, route, 'clear', false, log)
        assert.deepEqual(
          result,
          left({ _tag: 'Rejected', cause: slot ? 'lost slot' : 'lost tile' }),
        )
        assert.deepEqual(log, [
          'lend tile',
          'lend slot',
          slot ? 'free slot' : 'free tile',
          'lookup',
          'settled',
          ...(slot
            ? ['pending 1', 'free tile']
            : ['filled 1', 'take 1', 'free slot']),
          'flush',
          'close',
        ])
        console.log('C13', route, log.join(' → '))
      }
      function nightMap(route: Route, fixed?: Fault) {
        return async (c: Controls) => {
          const fault =
            fixed ??
            (await c.choose.at('map', {
              clear: 'clear',
              missing: 'missing',
              damaged: 'damaged',
              leave: 'leave',
              stop: 'stop',
              offline: 'offline',
              queued: 'queued',
            } as const))
          const stuck = await c.choose.at('press', { clean: false, jam: true })
          const log: string[] = []
          const cut =
            fault === 'clear' &&
            (await c.choose.at('power', { on: false, off: true }))
              ? c.gate('stop').then(() => {
                  log.push('stop')
                  c.abort('power')
                })
              : undefined
          const result = await render(c, route, fault, stuck, log)
          log.push('joined')
          await cut
          return { fault, stuck, log, exit: result.toJSON() }
        }
      }
      const audit = await checkSchedules(
        nightMap('paired'),
        ({ log, exit, fault, stuck }) => {
          const stop = log.indexOf('stop')
          const interrupted = stop >= 0 && stop < log.indexOf('flush')
          const expected = ['lend tile']
          for (const id of [1, 2]) {
            expected.push('lend slot', 'lookup')
            if (stop === expected.length) {
              expected.push('stop', 'settled', `pending ${id}`, 'free slot')
              break
            }
            expected.push('settled')
            if (fault === 'offline' || (fault === 'missing' && id === 2)) {
              expected.push(
                `pending ${fault === 'missing' ? 8 : id}`,
                'free slot',
              )
              break
            }
            expected.push(`filled ${id}`)
            if (fault === 'leave' || (fault === 'stop' && id === 2)) {
              if (fault === 'stop') expected.push('stop')
              expected.push(`pending ${id}`, 'free slot')
              break
            }
            expected.push(`take ${id}`, 'free slot')
            if (id === 2) {
              if (fault === 'damaged') expected.push('proof 10,20,20')
              else expected.push('proof 10,20,10', 'print', 'accepted')
            }
          }
          if (fault === 'queued') expected.push('stop')
          expected.push('free tile')
          expected.push('flush', stuck ? 'jam' : 'close', 'joined')
          if (stop >= 0 && !interrupted) {
            assert.ok(
              stop === expected.indexOf('flush') + 1 ||
                stop === expected.length,
            )
            expected.splice(stop, 0, 'stop')
          }
          assert.deepEqual(log, expected)
          const primary = interrupted
            ? { _tag: 'Aborted', reason: 'power' }
            : fault === 'offline'
              ? { _tag: 'Rejected', cause: 'offline' }
              : fault === 'damaged'
                ? damaged
                : fault === 'missing'
                  ? missing
                  : fault === 'leave'
                    ? abandoned
                    : undefined
          const failures = [{ cause: jam }]
          const error = !stuck
            ? primary
            : primary
              ? { _tag: 'Suppressed', error: primary, suppressed: failures }
              : { _tag: 'CleanupFailed', failures }
          assert.deepEqual(
            exit,
            error
              ? { _tag: 'Left', error }
              : { _tag: 'Right', value: [3, [10, 20, 10]] },
          )
          return right(undefined)
        },
      )
      assert.deepEqual(audit, right({ runs: 22 }))
      assert.deepEqual(
        await compareSchedules(nightMap('paired'), nightMap('call')),
        audit,
      )
      const diff = await compareSchedules(
        nightMap('paired', 'queued'),
        nightMap('split', 'queued'),
      )
      assert.ok(diff._tag === 'Left' && diff.error._tag === 'Violation')
      const { error, outcome, replay } = diff.error
      assert.ok(error._tag === 'Changed:log' && 'actual' in error)
      assert.deepEqual(error.actual.exit, outcome.exit)
      assert.deepEqual(error.actual.log.slice(-6), [
        'print',
        'stop',
        'free tile',
        'flush',
        'close',
        'joined',
      ])
      assert.deepEqual(outcome.log.slice(-7), [
        'print',
        'accepted',
        'stop',
        'free tile',
        'flush',
        'close',
        'joined',
      ])
      const repaired = await schedule(nightMap('call', 'queued'), { replay })
      assert.equal(repaired._tag, 'Right')
      assert.deepEqual(repaired.value.outcome, outcome)
      const early = await compareSchedules(
        nightMap('call', 'offline'),
        nightMap('lender', 'offline'),
      )
      assert.ok(early._tag === 'Left' && early.error._tag === 'Violation')
      const lost = early.error
      assert.ok(lost.error._tag === 'Changed:log' && 'actual' in lost.error)
      assert.deepEqual(lost.error.actual.exit, lost.outcome.exit)
      assert.deepEqual(lost.error.actual.log.slice(4, 7), [
        'free tile',
        'pending undefined',
        'free slot',
      ])
      assert.deepEqual(lost.outcome.log.slice(4, 7), [
        'pending 1',
        'free slot',
        'free tile',
      ])
      const owned = await schedule(nightMap('paired', 'offline'), {
        replay: lost.replay,
      })
      assert.equal(owned._tag, 'Right')
      assert.deepEqual(owned.value.outcome, lost.outcome)
      console.log('C13 lender', lost.error.actual.log.join(' → '))
      console.log('C13 owner', lost.outcome.log.join(' → '))
      console.log('C13 ·', audit.value.runs, 'map schedules agreed')

      if (process.argv.includes('--bench')) {
        const { measure } = await import('./measure.ts')
        const routes: Route[] = ['call', 'paired']
        if (process.argv.includes('--reverse')) routes.reverse()
        for (const route of routes) {
          const run = () => render(desk, route, 'clear', false, [])
          await measure(route, 'palette', run, async (iterations) => {
            let sum = 0
            for (let i = 0; i < iterations; i++) {
              const result = await run()
              if (result._tag === 'Left') throw result.error
              sum += result.value[0] + result.value[1][1]!
            }
            assert.equal(sum, 23 * iterations)
          })
        }
      }
    }

    if (operations) {
      const { attempt, recover } = await import('../src/index.ts')
      // Acquiring after the cursors puts this handle ABOVE them on the
      // scope's release stack. A suspended finally is still a reader.
      async function lastReader(run: typeof meet) {
        const order: string[] = []
        const stopped = await scoped(async function* () {
          return yield* run(
            function* () {
              const handle = yield* during(() =>
                acquire(
                  (): { open: boolean } => ({ open: true }),
                  (value) => {
                    value.open = false
                    order.push('release')
                  },
                ),
              )
              try {
                yield* demand.send(42)
              } finally {
                order.push(handle.open ? 'live' : 'closed')
              }
            },
            function* () {
              yield* demand.receive()
              return yield* left(veto)
            },
          )
        })
        assert.deepEqual(stopped, left(veto))
        return order
      }
      const late = await lastReader(driver({ lateClose: true }))
      const timely = await lastReader(meet)
      assert.deepEqual(late, ['release', 'closed'])
      assert.deepEqual(timely, ['live', 'release'])
      console.log('C8 reader', late.join(' → '), 'vs', timely.join(' → '))

      // Both loans use the same payload. Inspect a negative on the way
      // out and its proof on the way back. Rotate the first suspension.
      const exchange = dialogue<Uint8Array, Uint8Array>()
      const permission = wire<'print'>()
      const dust = { _tag: 'Dust' } as const
      const faults = {
        acquire: { _tag: 'Locked' },
        attempt: { _tag: 'Fogged' },
        recover: { _tag: 'Scratched' },
        fork: { _tag: 'Lost' },
      } as const
      type OperationName = keyof typeof faults
      type Frame = 'negative' | 'proof'
      type Incident =
        | 'ok'
        | 'veto'
        | 'refuse'
        | 'cancel'
        | 'damage'
        | 'interrupted'
      type Report = Exit<
        typeof veto | typeof abandoned | (typeof faults)[OperationName],
        readonly [number, number],
        typeof jam
      >
      async function trial(
        op: OperationName,
        target: Frame,
        mode: Incident,
        child: boolean,
        premature = false,
      ) {
        const c = new AbortController()
        const log: string[] = []
        const parked = Promise.withResolvers<void>()
        const finish = Promise.withResolvers<void>()
        const cancelling = mode === 'cancel' || mode === 'interrupted'
        const damage = mode === 'damage' || mode === 'interrupted'
        function* lend<K extends PortId>(
          frame: Frame,
          port: Out<K, Uint8Array>,
          n: number,
        ) {
          const view = new Uint8Array([n])
          using _loan = {
            [Symbol.dispose]() {
              view.buffer.transfer()
              log.push(`${frame} free`)
            },
          }
          yield* port.send(view)
          assert.equal(view.byteLength, 1)
          log.push(`${frame} ack`)
        }
        function* read<K extends PortId>(
          frame: Frame,
          port: In<K, Uint8Array>,
          owner: ScopeSignal,
        ) {
          const view = yield* port.receive()
          const selected = frame === target
          const n = yield* recover(left(dust), {
            Dust() {
              assert.equal(view.byteLength, 1)
              log.push(`${frame} inspect`)
              return selected && mode === 'veto' ? left(veto) : right(view[0]!)
            },
          })
          // Anything after this point can use the copy. The driver
          // must return the receipt before it even calls the thunk.
          function begin(s: ScopeSignal) {
            assert.equal(s, owner)
            assert.equal(view.byteLength, 0)
            log.push(`${frame} start`)
          }
          async function work() {
            if (selected && cancelling) {
              parked.resolve()
              await finish.promise
            }
            assert.equal(view.byteLength, 0)
            log.push(`${frame} settled`)
            return selected && (mode === 'refuse' || mode === 'damage')
          }
          function release() {
            log.push(`${frame} release`)
            return damage &&
              (selected || (mode === 'damage' && op === 'acquire'))
              ? left(jam)
              : right(undefined)
          }
          let answer: number
          switch (op) {
            case 'acquire':
              answer = yield* during((s) => {
                begin(s)
                return acquire(
                  async (actual) => {
                    assert.equal(actual, s)
                    return (await work()) ? left(faults.acquire) : right(n)
                  },
                  { release },
                )
              })
              break
            case 'attempt':
              answer = yield* during((s) => {
                begin(s)
                return attempt(
                  async () => {
                    if (await work()) throw faults.attempt
                    return n
                  },
                  () => faults.attempt,
                )
              })
              break
            case 'recover':
              answer = yield* during((s) => {
                begin(s)
                return recover(Promise.resolve(left(dust)), {
                  Dust: async () =>
                    (await work()) ? left(faults.recover) : right(n),
                })
              })
              break
            case 'fork':
              answer = yield* during((s) => {
                begin(s)
                return s.fork(async function* (worker) {
                  assert.notEqual(worker, s)
                  yield* acquire(() => frame, { release })
                  if (await work()) return yield* left(faults.fork)
                  return n
                })
              })
          }
          assert.equal(view.byteLength, 0)
          log.push(`${frame} resume`)
          return answer
        }
        async function* visit(s: ScopeSignal) {
          return yield* permission((allow, decision) =>
            exchange((camera, lab) =>
              meet(
                function* () {
                  try {
                    yield* lend('negative', camera, 41)
                    const frame = yield* read('proof', camera, s)
                    yield* allow.send('print')
                    return frame
                  } finally {
                    log.push('camera closed')
                  }
                },
                function* () {
                  try {
                    const n = yield* read('negative', lab, s)
                    yield* lend('proof', lab, n + 1)
                    // A receipt returns a loan. Only the separate decision
                    // authorizes a print after asynchronous verification.
                    if (premature) log.push('print')
                    const command = yield* decision.receive()
                    if (!premature) log.push(command)
                    return n
                  } finally {
                    log.push('lab closed')
                  }
                },
              ),
            ),
          )
        }
        const direct = () => scoped(c.signal, visit)
        const forked = () => scoped(c.signal, (s) => s.fork(visit))
        const exact: Same<Awaited<ReturnType<typeof direct>>, Report> = true
        const nested: Same<Awaited<ReturnType<typeof forked>>, Report> = true
        assert.ok(exact)
        assert.ok(nested)
        const result = child ? forked() : direct()
        if (cancelling) {
          await Promise.race([
            parked.promise,
            result.then(() => assert.fail('Never parked')),
          ])
          c.abort(stop)
          log.push('stop')
          await ready
          assert.equal(log.at(-1), 'stop')
          finish.resolve()
        }
        const outcome = await result
        log.push('joined')
        return { exit: outcome.toJSON(), log }
      }
      // The late refusal reaches the caller either way. Only the log
      // reveals that the lab already printed the unverified proof.
      const early = await trial('attempt', 'proof', 'refuse', false, true)
      const guarded = await trial('attempt', 'proof', 'refuse', false)
      assert.deepEqual(early.exit, guarded.exit)
      assert.equal(
        early.log.indexOf('print'),
        early.log.indexOf('proof free') + 1,
      )
      assert.deepEqual(
        early.log.filter((e) => e !== 'print'),
        guarded.log,
      )
      console.log('C8 premature', early.log.slice(6).join(' → '))
      console.log('C8 guarded', guarded.log.slice(6).join(' → '))

      // The exact same async helper should work in the ordinary program
      // and on either end of the dialogue. Recover only the dust report.
      type ScanResult<E = never> = Either<
        Exclude<
          ExitError<typeof dust | typeof faults.fork | E, typeof jam>,
          typeof dust
        >,
        readonly [number, number]
      >
      function together(mode: 'ok' | 'lost' | 'dirty') {
        const log: string[] = []
        async function* scan(s: ScopeSignal, n: number) {
          const lens = yield* acquire(() => n, {
            release(value) {
              log.push(`release ${value}`)
              return mode === 'lost' && value === 41
                ? left(jam)
                : right(undefined)
            },
          })
          const sample = yield* attempt(() => lens + 1)
          const job = s.fork(async function* () {
            log.push(`scan ${lens}`)
            yield* acquire(
              () => lens,
              (value) => {
                if (value === 42 && mode === 'dirty') throw spill
              },
            )
            if (mode === 'lost' && lens === 42) return yield* left(faults.fork)
            return yield* left(dust)
          })
          return yield* recover(job.join(), { Dust: () => right(sample) })
        }
        const ordinary = () =>
          scoped(async function* (s) {
            const proof = yield* scan(s, 41)
            return [yield* scan(s, proof), proof] as const
          })
        const peers = () =>
          scoped(async function* () {
            return yield* dialogue<number, number>()((camera, lab) =>
              meet(
                function* () {
                  yield* camera.send(41)
                  const proof = yield* camera.receive()
                  return yield* during((owner) => scan(owner, proof))
                },
                function* () {
                  const n = yield* lab.receive()
                  const proof = yield* during((owner) => scan(owner, n))
                  yield* lab.send(proof)
                  return proof
                },
              ),
            )
          })
        const direct: Same<
          Awaited<ReturnType<typeof ordinary>>,
          ScanResult
        > = true
        const paired: Same<
          Awaited<ReturnType<typeof peers>>,
          ScanResult<typeof abandoned>
        > = true
        assert.ok(direct)
        assert.ok(paired)
        return { ordinary, peers, log }
      }
      for (const mode of ['ok', 'lost', 'dirty'] as const) {
        const control = together(mode)
        const candidate = together(mode)
        const exit = await candidate.peers()
        assert.deepEqual(exit, await control.ordinary())
        assert.deepEqual(candidate.log, control.log)
        assert.deepEqual(candidate.log, [
          'scan 41',
          'scan 42',
          'release 42',
          'release 41',
        ])
        assert.deepEqual(
          exit.toJSON(),
          mode === 'ok'
            ? { _tag: 'Right', value: [43, 42] }
            : {
                _tag: 'Left',
                error: {
                  _tag: 'Suppressed',
                  error: mode === 'lost' ? faults.fork : dust,
                  suppressed: [
                    {
                      cause:
                        mode === 'lost'
                          ? jam
                          : { _tag: 'Rejected', cause: spill },
                    },
                  ],
                },
              },
        )
      }

      // Native control. A single pull on an async generator can span
      // the entire read. No ticket comes back at the internal await.
      const reading = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const remote = new Uint8Array([42])
      const trace: string[] = []
      function* lend() {
        try {
          yield* film.send(remote)
          trace.push('ack')
        } finally {
          remote.buffer.transfer()
          trace.push('free')
        }
      }
      async function* hiddenWait() {
        const view = yield* film.receive()
        return yield* attempt(async () => {
          trace.push('start')
          reading.resolve()
          await resume.promise
          trace.push('read')
          return view[0]
        })
      }
      const sender = lend()
      const receiver = hiddenWait()
      const ticket = await receiver.next()
      assert.ok(!ticket.done && 'kind' in ticket.value)
      const pending = receiver.next(park(sender))
      await reading.promise
      assert.equal(remote.byteLength, 1)
      assert.deepEqual(trace, ['start'])
      resume.resolve()
      assert.deepEqual(await pending, { done: true, value: 42 })
      assert.ok(sender.next(ticket.value).done)
      assert.equal(remote.byteLength, 0)
      assert.deepEqual(trace, ['start', 'read', 'ack', 'free'])
      console.log('C8 async generator', trace.join(' → '))

      // Even an immediate Left from an attempt comes after a suspension.
      // Moving the same decision into synchronous recovery keeps the veto.
      async function cutoff(lazy: boolean) {
        const log: string[] = []
        const view = new Uint8Array([42])
        const result = await scoped(async function* () {
          return yield* meet(
            function* () {
              try {
                yield* film.send(view)
                log.push('ack')
              } finally {
                view.buffer.transfer()
                log.push('free')
              }
            },
            function* () {
              const borrowed = yield* film.receive()
              const refuse = () => {
                log.push(`refuse ${borrowed.byteLength}`)
                return left(veto)
              }
              return lazy
                ? yield* during(() => attempt(refuse))
                : yield* recover(left(dust), { Dust: refuse })
            },
          )
        })
        assert.deepEqual(result, left(veto))
        return log
      }
      assert.deepEqual(await cutoff(false), ['refuse 1', 'free'])
      assert.deepEqual(await cutoff(true), ['ack', 'free', 'refuse 0'])

      // Repeated return() must drain the outer finally without opening
      // new resources or acknowledging a request during shutdown.
      const blocked: string[] = []
      const cleanup = await scoped(async function* () {
        return yield* meet(
          function* () {
            try {
              try {
                yield* demand.send(1)
              } finally {
                yield* during(() => attempt(() => blocked.push('started')))
              }
            } finally {
              blocked.push('drained')
            }
          },
          function* () {
            yield* demand.receive()
            return yield* left(veto)
          },
        )
      })
      assert.deepEqual(blocked, ['drained'])
      assert.deepEqual(cleanup.toJSON(), {
        _tag: 'Left',
        error: {
          _tag: 'Suppressed',
          error: veto,
          suppressed: [
            {
              cause: {
                _tag: 'Rejected',
                cause: new Error(
                  'Cannot start a scope operation during cleanup',
                ),
              },
            },
          ],
        },
      })

      function* invalidDelegation(s: ScopeSignal) {
        // @ts-expect-error a synchronous peer cannot delegate an async cursor directly
        yield* attempt(() => 42)
        // @ts-expect-error the adapter takes a factory, never an already-started fork
        yield* during(s.fork(() => right(42)))
        // @ts-expect-error an outcome returned from an async helper would hide the refusal
        yield* during(async function* () {
          yield* attempt(() => 1)
          return left(veto)
        })
        // @ts-expect-error delegation returns the actual success value
        const failure: string = yield* during(() => attempt(() => 42))
        const open = () => during(() => acquire(() => new DisposableStack()))
        // @ts-expect-error an owned request cannot serve as demand's matching receiver
        void meet(() => demand.send(1), open)
        // @ts-expect-error a handled error cannot escape the conversation
        const escaped: Extract<Report, { _tag: 'Left' }>['error'] = dust
        return [failure, escaped]
      }
      assert.ok(invalidDelegation)

      function expectedExit(op: OperationName, mode: Incident, child: boolean) {
        const aborted = { _tag: 'Aborted', reason: stop }
        switch (mode) {
          case 'ok':
            return right([42, 41])
          case 'veto':
            return left(veto)
          case 'refuse':
            return left(faults[op])
          case 'cancel':
            return left(aborted)
          case 'damage':
          case 'interrupted': {
            // Interrupted child cleanup crosses the join as a defect
            // once. A direct owner's own release keeps its typed cause.
            const interrupted = mode === 'interrupted'
            const lost = interrupted && (child || op === 'fork')
            return left({
              _tag: 'Suppressed',
              error: interrupted ? aborted : faults[op],
              suppressed: [
                { cause: lost ? { _tag: 'Rejected', cause: jam } : jam },
              ],
            })
          }
        }
      }
      let runs = 0
      for (const op of ['acquire', 'attempt', 'recover', 'fork'] as const) {
        for (const target of ['negative', 'proof'] as const) {
          for (const mode of [
            'ok',
            'veto',
            'refuse',
            'cancel',
            'damage',
            'interrupted',
          ] as const) {
            // Damage needs a real handle to close. A failed opening has
            // none unless the first exchange already acquired one.
            if (
              mode === 'damage' &&
              op !== 'fork' &&
              !(op === 'acquire' && target === 'proof')
            )
              continue
            if (mode === 'interrupted' && op !== 'fork' && op !== 'acquire')
              continue
            if (mode === 'ok' && target === 'proof') continue
            const direct = await trial(op, target, mode, false)
            const nested = await trial(op, target, mode, true)
            assert.deepEqual(nested.log, direct.log)
            assert.deepEqual(
              direct.exit,
              expectedExit(op, mode, false).toJSON(),
            )
            assert.deepEqual(nested.exit, expectedExit(op, mode, true).toJSON())
            runs += 2

            const expected: string[] = []
            const releases: string[] = []
            for (const frame of ['negative', 'proof'] as const) {
              const incident = frame === target ? mode : 'ok'
              expected.push(`${frame} inspect`)
              if (incident === 'veto') break
              expected.push(`${frame} ack`, `${frame} free`, `${frame} start`)
              const cancelled =
                incident === 'cancel' || incident === 'interrupted'
              if (cancelled) expected.push('stop')
              expected.push(`${frame} settled`)
              if (op === 'fork') expected.push(`${frame} release`)
              if (op === 'acquire' && (incident === 'ok' || cancelled))
                releases.unshift(`${frame} release`)
              if (incident !== 'ok') break
              expected.push(`${frame} resume`)
            }
            if (mode === 'ok') expected.push('print')
            if (mode === 'veto' && target === 'proof')
              expected.push('proof free')
            expected.push('lab closed')
            if (mode === 'veto' && target === 'negative')
              expected.push('negative free')
            expected.push('camera closed', ...releases, 'joined')
            assert.deepEqual(direct.log, expected)
          }
        }
      }
      console.log('C8', runs, 'operation traces verified')
    }

    if (nesting) {
      // C10. The seal that needed its own proof. Only the lab knows
      // that checking a negative requires a second conversation.
      const faded = { _tag: 'Faded' } as const
      const forged = { _tag: 'Forged' } as const
      type Seal = { serial: number }
      const archive = dialogue<number, Seal>()
      const cases = {
        print: 'print',
        faded: 'faded',
        missing: 'missing',
        forged: 'forged',
        wrong: 'wrong',
        stopSeal: 'stopSeal',
        stopProof: 'stopProof',
      } as const
      type Case = keyof typeof cases
      type Setup = {
        mode: Case
        spill: boolean
        jam: boolean
        cancel: boolean
        queued?: 'seal' | 'proof'
      }
      type Report = Exit<
        typeof faded | typeof forged | typeof bad | typeof abandoned,
        readonly [number, { printed: number }],
        typeof spill | typeof jam
      >
      type Route =
        | 'ordinary'
        | 'inline'
        | 'calls'
        | 'late check'
        | 'paired'
        | 'blind seal'
        | 'blind proof'
      function shift(
        c: Pick<Controls, 'signal' | 'gate' | 'abort'>,
        route: Route,
        child: boolean,
        setup: Setup,
        log: string[],
        circular = false,
      ) {
        const { mode } = setup
        const direct =
          route === 'ordinary' ||
          route === 'late check' ||
          route === 'calls' ||
          route === 'inline'
        let pressOwner: ScopeSignal | undefined
        const closed: string[] = []
        const key = Promise.withResolvers<boolean>()
        function grant() {
          log.push('key')
          key.resolve(true)
        }
        function lights() {
          log.push('cancel')
          c.abort(stop)
        }
        function open<E extends { _tag: string }>(
          which: 'archive' | 'press',
          fault: E,
          fail: boolean,
        ) {
          return acquire(
            (signal) => {
              if (which === 'press') pressOwner = signal
              else {
                assert.ok(pressOwner)
                assert.equal(signal !== pressOwner, child)
              }
              log.push(`open ${which}`)
              return { signal, which }
            },
            {
              async release(handle) {
                assert.equal(handle.which, which)
                if (!direct) {
                  for (const peer of which === 'archive'
                    ? ['courier', 'clerk']
                    : ['camera', 'lab', 'courier', 'clerk'])
                    assert.ok(closed.includes(peer))
                }
                log.push(`flush ${which}`)
                await c.gate(which)
                log.push(fail ? fault._tag : `close ${which}`)
                return fail ? left(fault) : right(undefined)
              },
            },
          )
        }
        async function stamp(signal: ScopeSignal) {
          log.push('need key')
          const stopWaiting = () => key.resolve(false)
          signal.throwIfAborted()
          signal.addEventListener('abort', stopWaiting, { once: true })
          try {
            if (!(await key.promise)) {
              log.push('stop waiting')
              signal.throwIfAborted()
            }
          } finally {
            signal.removeEventListener('abort', stopWaiting)
          }
          log.push('stamp')
          await c.gate('stamp')
          log.push('settled')
        }
        function* inspectSeal(seal: Seal) {
          log.push('inspect seal')
          if (mode === 'stopSeal') lights()
          if (setup.queued === 'seal') queueMicrotask(lights)
          if (seal.serial !== 42) return yield* left(forged)
          return seal.serial
        }
        function* inspectProof(proof: Proof) {
          log.push('inspect proof')
          if (mode === 'stopProof') lights()
          if (setup.queued === 'proof') queueMicrotask(lights)
          if (proof.frame !== 42) return yield* left(bad)
          return proof.frame
        }
        function serial(n: number) {
          return { serial: mode === 'forged' ? n + 1 : n }
        }
        function image(n: number) {
          return { frame: mode === 'wrong' ? n + 1 : n }
        }
        function* frame<Y extends Command, A>(
          name: string,
          source: Generator<Y, A, Step>,
        ) {
          try {
            return yield* source
          } finally {
            closed.push(name)
          }
        }
        // Ordinary control. The author of the call must put the acknowledgement
        // after inspection and check the owner before continuing each time.
        async function* ordinaryArchive(n: number) {
          const { signal } = yield* open('archive', spill, setup.spill)
          log.push('inspect request')
          if (mode === 'faded') return yield* left(faded)
          log.push('request ack')
          await stamp(signal)
          signal.throwIfAborted()
          if (mode === 'missing') return yield* left(abandoned)
          // C11. Narrow a synchronous outcome before crossing the
          // async generator's implicit await on successful delegation.
          const check =
            route === 'inline'
              ? either(() => inspectSeal(serial(n)))
              : undefined
          if (check?._tag === 'Left') return yield* check
          const accepted = check ? check.value : yield* inspectSeal(serial(n))
          signal.throwIfAborted()
          log.push('seal ack')
          return [accepted, n] as const
        }
        async function* ordinaryPress(s: ScopeSignal) {
          yield* open('press', jam, setup.jam)
          const view = new Uint8Array([42])
          const copy = view[0]!
          log.push('copy', 'negative ack')
          view.buffer.transfer()
          if (!circular) grant()
          const [n] = child
            ? yield* s.fork(() => ordinaryArchive(copy))
            : yield* ordinaryArchive(copy)
          if (route !== 'late check') s.throwIfAborted()
          log.push('archive returned')
          if (circular) grant()
          const check =
            route === 'inline'
              ? either(() => inspectProof(image(n)))
              : undefined
          if (check?._tag === 'Left') return yield* check
          const accepted = check ? check.value : yield* inspectProof(image(n))
          s.throwIfAborted()
          log.push('proof ack', 'print')
          return [accepted, { printed: n }] as const
        }

        // C11. Delete the two drivers. For a fixed conversation the
        // four receivers can be ordinary functions returning Either.
        async function* callArchive(n: number) {
          const { signal } = yield* open('archive', spill, setup.spill)
          const request = yield* deliver(
            signal,
            () => {
              log.push('inspect request')
              return mode === 'faded' ? left(faded) : right(n)
            },
            () => {
              log.push('request ack')
            },
          )
          await stamp(signal)
          signal.throwIfAborted()
          if (mode === 'missing') return yield* left(abandoned)
          const accepted = yield* deliver(
            signal,
            () => either(() => inspectSeal(serial(request))),
            () => {
              log.push('seal ack')
            },
          )
          return [accepted, request] as const
        }
        async function* callPress(s: ScopeSignal) {
          yield* open('press', jam, setup.jam)
          function lend() {
            const view = new Uint8Array([42])
            try {
              return deliver(
                s,
                () => {
                  log.push('copy')
                  return right(view[0]!)
                },
                () => {
                  log.push('negative ack')
                },
              )
            } finally {
              view.buffer.transfer()
            }
          }
          const copy = yield* lend()
          if (!circular) grant()
          const [n] = child
            ? yield* s.fork(() => callArchive(copy))
            : yield* callArchive(copy)
          const accepted = yield* deliver(
            s,
            () => {
              log.push('archive returned')
              if (circular) grant()
              return either(() => inspectProof(image(n)))
            },
            () => {
              log.push('proof ack', 'print')
            },
          )
          return [accepted, { printed: n }] as const
        }

        function file(n: number) {
          const pair = route === 'blind seal' ? blind : meet
          return archive((courier, clerk) => {
            function* submit() {
              yield* courier.send(n)
              log.push('request ack')
              return yield* inspectSeal(yield* courier.receive())
            }
            function* issue() {
              const { signal } = yield* during(() =>
                open('archive', spill, setup.spill),
              )
              const request = yield* clerk.receive()
              log.push('inspect request')
              if (mode === 'faded') return yield* left(faded)
              yield* new Pause(() => stamp(signal))
              if (mode !== 'missing') {
                yield* clerk.send(serial(request))
                log.push('seal ack')
              }
              return request
            }
            return pair(
              () => frame('courier', submit()),
              () => frame('clerk', issue()),
            )
          })
        }

        async function* pairedPress() {
          yield* open('press', jam, setup.jam)
          const pair = route === 'blind proof' ? blind : meet
          return yield* exchangeProof((camera, lab) => {
            function* shoot() {
              const view = new Uint8Array([42])
              try {
                yield* camera.send(view)
                log.push('negative ack')
              } finally {
                view.buffer.transfer()
              }
              if (!circular) grant()
              const received = yield* camera.receive()
              if (circular) grant()
              return yield* inspectProof(received)
            }
            function* develop() {
              const view = yield* lab.receive()
              const copy = view[0]!
              log.push('copy')
              function start() {
                assert.equal(view.byteLength, 0)
                return file(copy)
              }
              const [n] = child
                ? yield* during((s) => s.fork(start))
                : yield* during(start)
              log.push('archive returned')
              yield* lab.send(image(n))
              log.push('proof ack', 'print')
              return { printed: n }
            }
            return pair(
              () => frame('camera', shoot()),
              () => frame('lab', develop()),
            )
          })
        }
        // The inner receipt is private. Its refusals and release still
        // travel through the outer delegate.
        const archiveOnly = () => scoped(() => file(42))
        const inner: Same<
          Awaited<ReturnType<typeof archiveOnly>>,
          Exit<
            typeof faded | typeof forged | typeof abandoned,
            readonly [number, number],
            typeof spill
          >
        > = true
        assert.ok(inner)
        const run = () => scoped(c.signal, pairedPress)
        const calls = () => scoped(c.signal, callPress)
        const plain = () => scoped(c.signal, ordinaryPress)
        const reduced: Same<Awaited<ReturnType<typeof calls>>, Report> = true
        const original: Same<Awaited<ReturnType<typeof plain>>, Report> = true
        assert.ok(reduced)
        assert.ok(original)
        const exact: Same<Awaited<ReturnType<typeof run>>, Report> = true
        assert.ok(exact)
        async function execute() {
          const pending = setup.cancel
            ? c.gate('cancel').then(lights)
            : undefined
          const exit =
            route === 'calls'
              ? await calls()
              : direct
                ? await plain()
                : await run()
          if (!direct)
            assert.deepEqual(closed.sort(), [
              'camera',
              'clerk',
              'courier',
              'lab',
            ])
          log.push('joined')
          await pending
          return { setup, exit: exit.toJSON(), log }
        }
        return execute()
      }
      function scenario(route: Route, child: boolean, fixed?: Setup) {
        return async (c: Controls) => {
          if (fixed) return shift(c, route, child, fixed, [])
          const mode = await c.choose.at('proof', cases)
          const setup = {
            mode,
            spill: await c.choose.at('ink', { ok: false, spill: true }),
            jam: await c.choose.at('paper', { ok: false, jam: true }),
            cancel:
              mode !== 'stopProof' &&
              mode !== 'stopSeal' &&
              (await c.choose.at('lights', { on: true, off: false })),
          }
          return shift(c, route, child, setup, [])
        }
      }
      function invalidNesting() {
        const supply = () => demand.send(42)
        const inner = () => during(() => meet(supply, () => demand.receive()))
        // @ts-expect-error an inner receive cannot answer an outer send
        void meet(supply, inner)
        // @ts-expect-error the inner release cannot refuse an outer proof
        const failure: Extract<Report, { _tag: 'Left' }>['error'] = spill
        return failure
      }
      assert.ok(invalidNesting)

      // The reference checks progress and failure independently of
      // differential replay. Once a scope closes, its primary is fixed.
      function audit(child: boolean) {
        return checkSchedules(
          scenario('paired', child),
          ({ setup, exit, log }) => {
            const { mode } = setup
            const at = log.indexOf('cancel')
            const before = at < 0 ? undefined : log[at - 1]
            const duringStamp = before === 'stamp'
            const lostChild =
              child &&
              (duringStamp ||
                before === 'inspect seal' ||
                before === 'flush archive')
            const aborted =
              lostChild ||
              duringStamp ||
              before === 'inspect seal' ||
              before === 'inspect proof'
            const sealed =
              !duringStamp &&
              (mode === 'print' || mode === 'wrong' || mode === 'stopProof')
            const returned = sealed && !lostChild && !(child && setup.spill)
            const printed = returned && mode === 'print'
            const expected = [
              'open press',
              'copy',
              'negative ack',
              'key',
              'open archive',
              'inspect request',
            ]
            if (mode !== 'faded') {
              expected.push('request ack', 'need key', 'stamp', 'settled')
              if (!duringStamp && mode !== 'missing')
                expected.push('inspect seal')
              if (sealed) expected.push('seal ack')
            }
            const flush = [
              'flush archive',
              setup.spill ? 'Spill' : 'close archive',
            ]
            if (child) expected.push(...flush)
            if (returned) expected.push('archive returned', 'inspect proof')
            if (printed) expected.push('proof ack', 'print')
            if (!child) expected.push(...flush)
            expected.push(
              'flush press',
              setup.jam ? 'Jam' : 'close press',
              'joined',
            )
            if (setup.cancel) {
              assert.ok(
                before === 'stamp' ||
                  before === 'flush archive' ||
                  before === 'flush press' ||
                  before === 'joined',
              )
              expected.splice(expected.indexOf(before) + 1, 0, 'cancel')
            } else if (
              mode === 'stopSeal' ||
              (mode === 'stopProof' && returned)
            ) {
              const where =
                mode === 'stopSeal' ? 'inspect seal' : 'inspect proof'
              expected.splice(expected.indexOf(where) + 1, 0, 'cancel')
            }
            assert.deepEqual(log, expected)

            const primary = aborted
              ? { _tag: 'Aborted', reason: stop }
              : mode === 'faded'
                ? faded
                : mode === 'missing'
                  ? abandoned
                  : mode === 'forged'
                    ? forged
                    : returned && mode === 'wrong'
                      ? bad
                      : undefined
            const outer = setup.jam ? [{ cause: jam }] : []
            const inner = setup.spill
              ? [
                  {
                    cause: lostChild
                      ? { _tag: 'Rejected', cause: spill }
                      : spill,
                  },
                ]
              : []
            const failures = child ? [...inner, ...outer] : [...outer, ...inner]
            const error =
              failures.length === 0
                ? primary
                : primary
                  ? { _tag: 'Suppressed', error: primary, suppressed: failures }
                  : { _tag: 'CleanupFailed', failures }
            assert.deepEqual(
              exit,
              error
                ? { _tag: 'Left', error }
                : { _tag: 'Right', value: [42, { printed: 42 }] },
            )
            return right(undefined)
          },
        )
      }
      const clean: Setup = {
        mode: 'print',
        spill: false,
        jam: false,
        cancel: false,
      }
      for (const child of [false, true]) {
        const checked = await audit(child)
        assert.deepEqual(checked, right({ runs: 104 }))
        assert.deepEqual(
          await compareSchedules(
            scenario('ordinary', child),
            scenario('paired', child),
          ),
          checked,
        )
        console.log(
          'C10',
          child ? 'child' : 'shared',
          checked.value.runs,
          'schedules verified',
        )
      }
      // The exact same exit hides an extra receipt, print or inspection.
      for (const [route, mode, extra] of [
        ['blind seal', 'forged', ['seal ack']],
        ['blind proof', 'wrong', ['proof ack', 'print']],
        ['blind seal', 'stopSeal', ['seal ack']],
        ['blind proof', 'stopProof', ['proof ack', 'print']],
        ['late check', 'print', ['archive returned', 'inspect proof']],
      ] as const) {
        const fixed = { ...clean, mode, cancel: route === 'late check' }
        const diff = await compareSchedules(
          scenario('paired', true, fixed),
          scenario(route, true, fixed),
        )
        assert.ok(diff._tag === 'Left' && diff.error._tag === 'Violation')
        const { error, outcome, replay } = diff.error
        assert.ok(
          error._tag === 'Changed:log' &&
            'actual' in error &&
            error.index !== undefined,
        )
        assert.deepEqual(error.actual.exit, outcome.exit)
        const changed = [...error.actual.log]
        assert.deepEqual(changed.splice(error.index, extra.length), extra)
        assert.deepEqual(changed, outcome.log)
        const repaired = await schedule(
          scenario(route === 'late check' ? 'ordinary' : 'paired', true, fixed),
          { replay },
        )
        assert.equal(repaired._tag, 'Right')
        assert.deepEqual(repaired.value.outcome, outcome)
        console.log('C10 replay', mode, 'removed', extra.join(' → '))
      }

      // Sharing the scope changes when the lab learns of the spill.
      // No successful print may depend on cleanup being infallible.
      const spilled = { ...clean, spill: true }
      const shared = await schedule(scenario('paired', false, spilled))
      assert.equal(shared._tag, 'Right')
      const separate = await schedule(scenario('paired', true, spilled), {
        replay: shared.value,
      })
      assert.equal(separate._tag, 'Right')
      assert.deepEqual(shared.value.outcome.exit, separate.value.outcome.exit)
      assert.ok(shared.value.outcome.log.includes('print'))
      assert.ok(!separate.value.outcome.log.includes('print'))
      console.log('C10 shared spill', shared.value.outcome.log.join(' → '))
      console.log('C10 child spill', separate.value.outcome.log.join(' → '))

      // The camera will give the key after seeing the proof. Only that
      // key can unlock the seal needed for the proof. No timer is involved.
      for (const child of [false, true]) {
        for (const route of review
          ? (['ordinary', 'paired', 'inline', 'calls'] as const)
          : (['ordinary', 'paired'] as const)) {
          for (const damaged of [false, true]) {
            const setup = { ...clean, spill: damaged, jam: damaged }
            const log: string[] = []
            const exits: unknown[] = []
            const blocked = await schedule(async (c) => {
              const result = await shift(c, route, child, setup, log, true)
              exits.push(result.exit)
              return result
            })
            assert.ok(
              blocked._tag === 'Left' && blocked.error._tag === 'Blocked',
            )
            assert.deepEqual(blocked.error.enabled, [])
            assert.deepEqual(log, [
              'open press',
              'copy',
              'negative ack',
              'open archive',
              'inspect request',
              'request ack',
              'need key',
              'stop waiting',
              'flush archive',
              damaged ? 'Spill' : 'close archive',
              'flush press',
              damaged ? 'Jam' : 'close press',
              'joined',
            ])
            const cancelled = { _tag: 'Aborted', reason: 'schedule stopped' }
            const suppressed = child
              ? [{ cause: { _tag: 'Rejected', cause: spill } }, { cause: jam }]
              : [{ cause: jam }, { cause: spill }]
            assert.deepEqual(exits, [
              {
                _tag: 'Left',
                error: damaged
                  ? { _tag: 'Suppressed', error: cancelled, suppressed }
                  : cancelled,
              },
            ])

            // Move only the key. Even with both releases still failing,
            // the clerk can now issue the seal and finish the inner work.
            const fixed = await schedule(scenario(route, child, setup))
            assert.equal(fixed._tag, 'Right')
            assert.ok(fixed.value.outcome.log.includes('seal ack'))
            assert.deepEqual(
              fixed.value.outcome.exit,
              damaged
                ? {
                    _tag: 'Left',
                    error: {
                      _tag: 'CleanupFailed',
                      failures: child
                        ? [{ cause: spill }, { cause: jam }]
                        : [{ cause: jam }, { cause: spill }],
                    },
                  }
                : { _tag: 'Right', value: [42, { printed: 42 }] },
            )
            if (route === 'paired' && damaged)
              console.log(
                'C10',
                child ? 'child' : 'shared',
                blocked.error._tag,
                log.join(' → '),
              )
          }
        }
      }
      if (review) {
        function invalidDelivery(s: ScopeSignal) {
          const ack = () => undefined
          // @ts-expect-error a pending decision cannot be acknowledged synchronously
          deliver(s, async () => right(42), ack)
          // @ts-expect-error a promise hidden inside a success is still pending
          deliver(s, () => right(Promise.resolve(42)), ack)
          // @ts-expect-error a returned refusal must not be a successful decision
          deliver(s, () => right(left(forged)), ack)
          deliver(
            s,
            () => right(42),
            // @ts-expect-error the receiver determines the acknowledgement type
            (_answer: string) => undefined,
          )
          deliver(
            s,
            () => right(42),
            // @ts-expect-error an async acknowledgement would run outside the owner's join
            async () => {},
          )
        }
        assert.ok(invalidDelivery)
        assert.deepEqual(await race(true, true), leaked)
        assert.deepEqual(await race(false, true), owned)

        for (const child of [false, true]) {
          for (const route of ['inline', 'calls'] as const) {
            assert.deepEqual(
              await compareSchedules(
                scenario('paired', child),
                scenario(route, child),
              ),
              right({ runs: 104 }),
            )
          }
          // The scheduler explores named gates. A microtask posted inside
          // the receiver exposes a different boundary before the receipt.
          for (const queued of ['seal', 'proof'] as const) {
            for (const refused of [false, true]) {
              const mode = refused
                ? queued === 'seal'
                  ? 'forged'
                  : 'wrong'
                : 'print'
              const fixed: Setup = { ...clean, queued, mode }
              const reference = schedule(scenario('paired', child, fixed))
              const paired = await reference
              assert.equal(paired._tag, 'Right')
              const expected = paired.value.outcome
              assert.deepEqual(expected.exit, {
                _tag: 'Left',
                error: { _tag: 'Aborted', reason: stop },
              })
              const receipt =
                queued === 'seal' ? ['seal ack'] : ['proof ack', 'print']
              const index = expected.log.indexOf(`inspect ${queued}`) + 1
              assert.ok(index > 0)
              const committed = refused ? [] : receipt
              assert.deepEqual(
                expected.log.slice(index, index + committed.length + 1),
                [...committed, 'cancel'],
              )
              for (const route of ['ordinary', 'inline', 'calls'] as const) {
                const actual: Awaited<typeof reference> = await schedule(
                  scenario(route, child, fixed),
                  {
                    replay: paired.value,
                  },
                )
                assert.equal(actual._tag, 'Right')
                const log = [...expected.log]
                if (route === 'ordinary') log.splice(index, committed.length)
                assert.deepEqual(actual.value.outcome, { ...expected, log })
              }
            }
          }
          console.log(
            'C11',
            child ? 'child' : 'shared',
            'both reductions matched 104 schedules and four queued cancellations',
          )
        }

        if (process.argv.includes('--bench')) {
          const { measure } = await import('./measure.ts')
          const controller = new AbortController()
          const controls = {
            signal: controller.signal,
            gate: () => ready,
            abort: () => assert.fail('Unexpected cancellation'),
          }
          const routes: Route[] = ['ordinary', 'inline', 'calls', 'paired']
          if (process.argv.includes('--reverse')) routes.reverse()
          for (const child of [false, true]) {
            for (const route of routes) {
              const run = () => shift(controls, route, child, clean, [])
              const sample = await run()
              assert.deepEqual(sample.exit, {
                _tag: 'Right',
                value: [42, { printed: 42 }],
              })
              assert.deepEqual(
                sample.log,
                (await shift(controls, 'ordinary', child, clean, [])).log,
              )
              await measure(
                route,
                child ? 'archive-child' : 'archive-shared',
                run,
                async (iterations) => {
                  let sum = 0
                  for (let i = 0; i < iterations; i++) {
                    const { exit } = await run()
                    if (exit._tag === 'Left') throw exit.error
                    sum += exit.value[0] + exit.value[1].printed
                  }
                  assert.equal(sum, 84 * iterations)
                },
              )
            }
          }
        }
      }
    }
  }

  // C9. The press stays open across many conversations. Count releases
  // separately from the reachability of the actual generators and handles.
  if (lifetime) {
    const retained = driver({ retention: 'original' })
    const collect = process.versions.bun ? () => Bun.gc(true) : globalThis.gc
    const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
    function ledger() {
      return {
        peers: [] as WeakRef<object>[],
        handles: [] as WeakRef<object>[],
        owners: [] as WeakRef<ScopeSignal>[],
        seen: new WeakSet<ScopeSignal>(),
        closed: 0,
        released: 0,
        peak: 0,
      }
    }
    type Ledger = ReturnType<typeof ledger>
    function count(refs: WeakRef<object>[]) {
      return refs.filter((ref) => ref.deref() !== undefined).length
    }
    async function sample(book: Ledger, name: string) {
      if (!collect) return
      // Both constructing and reading a WeakRef keep the target alive
      // for this job. Cross a task boundary before every collection.
      for (let i = 0; i < 3; i++) {
        await tick()
        collect()
      }
      console.log(
        name,
        book.handles.length,
        count(book.peers),
        count(book.handles),
        count(book.owners),
      )
    }

    type Gate = {
      fail: boolean
      stopped: PromiseWithResolvers<void>
      entered: PromiseWithResolvers<void>
      finish: PromiseWithResolvers<void>
      log: string[]
    }
    function conversationFor(book: Ledger, run: typeof meet, gate?: Gate) {
      function watch<T extends object>(peer: T) {
        book.peers.push(new WeakRef(peer))
        return peer
      }
      function* photographer() {
        try {
          const reel = yield* during(() =>
            acquire(
              (owner) => {
                const handle = { open: true, bytes: new Uint8Array([42]) }
                book.handles.push(new WeakRef(handle))
                if (!book.seen.has(owner)) {
                  book.seen.add(owner)
                  book.owners.push(new WeakRef(owner))
                }
                if (gate)
                  owner.addEventListener(
                    'abort',
                    () => {
                      gate.log.push('stop')
                      gate.stopped.resolve()
                    },
                    { once: true },
                  )
                book.peak = Math.max(
                  book.peak,
                  book.handles.length - book.released,
                )
                return handle
              },
              {
                async release(handle) {
                  assert.equal(handle.open, true)
                  if (gate) {
                    gate.log.push('release')
                    gate.entered.resolve()
                    await gate.finish.promise
                    assert.equal(handle.bytes[0], 42)
                    gate.log.push(gate.fail ? 'jam' : 'clean')
                  }
                  handle.open = false
                  handle.bytes.buffer.transfer()
                  book.released++
                  return gate?.fail ? left(jam) : right(undefined)
                },
              },
            ),
          )
          try {
            yield* demand.send(reel.bytes[0]!)
            return yield* receipt.receive()
          } finally {
            assert.equal(reel.open, true)
          }
        } finally {
          book.closed++
          gate?.log.push('photographer closed')
        }
      }
      function* printer() {
        try {
          const n = yield* demand.receive()
          if (gate) return yield* left(veto)
          yield* receipt.send({ read: n })
          return n
        } finally {
          book.closed++
          gate?.log.push('printer closed')
        }
      }
      return run(
        () => watch(photographer()),
        () => watch(printer()),
      )
    }

    const batches = 4
    const batch = 512
    async function repeat(name: string, run: typeof meet, child: boolean) {
      const book = ledger()
      const exit = await scoped(async function* (s) {
        for (let i = 1; i <= batches * batch; i++) {
          const [proof, n] = child
            ? yield* s.fork(() => conversationFor(book, run))
            : yield* conversationFor(book, run)
          assert.equal(proof.read, 42)
          assert.equal(n, 42)
          assert.equal(book.closed, 2 * i)
          assert.equal(book.released, child ? i : 0)
          if (i % batch === 0) await sample(book, name)
        }
        assert.equal(s.aborted, false)
        return book.peak
      })
      assert.deepEqual(exit, right(child ? 1 : batches * batch))
      assert.equal(book.released, batches * batch)
      assert.equal(book.owners.length, child ? batches * batch : 1)
      console.log(name, 'peak open', book.peak, 'released', book.released)
      return book
    }
    const later = new Map<string, Ledger>()
    if (collect)
      console.log(
        'C9 route / exchanges / live peers / live reels / live owners',
      )
    else
      console.log(
        'C9 checking lifetimes only. Use node --expose-gc for weak samples.',
      )
    for (const [name, run, child] of [
      ['C8 direct', retained, false],
      ['C8 clear only', driver({ retention: 'clear only' }), false],
      ['C9 direct', meet, false],
      ['C8 child', retained, true],
      ['C9 child', meet, true],
    ] as const) {
      const book = await repeat(name, run, child)
      later.set(name, book)
      await sample(book, `${name} joined`)
    }
    // The sibling wins while the failed conversation is flushing.
    // Wait for the loser's actual abort before letting the flush finish.
    async function interrupt(
      s: ScopeSignal,
      book: Ledger,
      run: typeof meet,
      fail: boolean,
      sampleName?: string,
    ) {
      const gate: Gate = {
        entered: Promise.withResolvers<void>(),
        stopped: Promise.withResolvers<void>(),
        finish: Promise.withResolvers<void>(),
        log: [],
        fail,
      }
      const result = s
        .forkRace([
          () => conversationFor(book, run, gate),
          async () => {
            await gate.entered.promise
            return right('winner')
          },
        ])
        .join()
        .then((exit) => {
          gate.log.push('joined')
          return exit
        })
      await Promise.race([gate.stopped.promise, result])
      assert.deepEqual(gate.log, [
        'printer closed',
        'photographer closed',
        'release',
        'stop',
      ])
      assert.equal(book.closed, book.handles.length * 2)
      assert.equal(book.released, book.handles.length - 1)
      if (sampleName) await sample(book, sampleName)
      assert.equal(gate.log.at(-1), 'stop')
      gate.finish.resolve()
      const answer = await result
      assert.deepEqual(gate.log, [
        'printer closed',
        'photographer closed',
        'release',
        'stop',
        fail ? 'jam' : 'clean',
        'joined',
      ])
      assert.equal(book.released, book.handles.length)
      assert.deepEqual(
        answer.toJSON(),
        fail
          ? {
              _tag: 'Left',
              error: {
                _tag: 'CleanupFailed',
                failures: [{ cause: { _tag: 'Rejected', cause: jam } }],
              },
            }
          : { _tag: 'Right', value: 'winner' },
      )
    }
    async function races(name: string, run: typeof meet) {
      const book = ledger()
      const attempts = 128
      const service = await scoped(async function* (s) {
        for (let i = 0; i < attempts; i++) {
          await interrupt(
            s,
            book,
            run,
            i % 2 === 0,
            i === 0 ? `${name} stopped` : undefined,
          )
          if (i === 0) await sample(book, `${name} joined`)
        }
        await sample(book, `${name} server live`)
        assert.equal(s.aborted, false)
        return yield* s.fork(() => conversationFor(book, run))
      })
      const exact: Same<
        typeof service,
        Exit<
          typeof veto | typeof abandoned,
          readonly [{ read: number }, number],
          typeof jam
        >
      > = true
      assert.ok(exact)
      assert.deepEqual(service, right([{ read: 42 }, 42]))
      assert.equal(book.peak, 1)
      assert.equal(book.released, attempts + 1)
      assert.equal(book.owners.length, attempts + 1)
      console.log(
        name,
        attempts,
        'interrupted releases and a fresh exchange verified',
      )
      return book
    }
    for (const [name, run] of [
      ['C8 race', retained],
      ['C9 race', meet],
    ] as const) {
      const book = await races(name, run)
      await sample(book, `${name} server closed`)
    }
    for (const [name, book] of later) await sample(book, `${name} later`)
  }
}
