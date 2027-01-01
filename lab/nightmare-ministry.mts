import assert from 'node:assert/strict'

import { untilAborted } from '../examples/until-aborted.mts'
import {
  acquire,
  left,
  right,
  scoped,
  type Exit,
  type ScopeSignal,
} from '../src/index.ts'
import {
  checkSchedules,
  compareSchedules,
  schedule,
  type Controls,
} from '../src/testing.ts'

// The Ministry of Interrupted Conversations. The switchboard connects
// only after BOTH subscribers lift their receivers. The clerk has to
// flush a recording before the exchange can issue a receipt.
type End = 'caller' | 'clerk'
type Mode = 'talk' | 'leave' | 'silent'
const gone = { _tag: 'Abandoned' } as const
const jam = { _tag: 'Jam' } as const
const stop = 'closing time'

function switchboard(c: Controls, mode: Mode, jammed: boolean, log: string[]) {
  const connected = Promise.withResolvers<void>()
  const open = new Set<End>()
  const greetings = {
    caller: Promise.withResolvers<void>(),
    clerk: Promise.withResolvers<void>(),
  }

  async function dial(end: End, signal: AbortSignal) {
    log.push(`lift ${end}`)
    assert.ok(!open.has(end))
    open.add(end)
    if (open.size === 2) connected.resolve()
    // Cancellation must also free a lone subscriber in the broken driver.
    const disconnect = () => connected.resolve()
    signal.addEventListener('abort', disconnect, { once: true })
    try {
      await connected.promise
    } finally {
      signal.removeEventListener('abort', disconnect)
    }
    if (mode === 'silent') {
      // Both parties insist on hearing hello before saying it.
      const other = end === 'caller' ? 'clerk' : 'caller'
      await Promise.race([greetings[other].promise, untilAborted(signal)])
      if (!signal.aborted) greetings[end].resolve()
    } else if (mode === 'leave' && end === 'clerk') {
      await untilAborted(signal)
    } else if (!signal.aborted) {
      // The switch cannot cancel an in-flight call. It still owes a join.
      await c.gate(end)
    }
    if (signal.aborted) {
      log.push(`stopped ${end}`)
      return false
    }
    if (mode === 'leave') {
      log.push('hang up')
      return false
    }
    log.push(`heard ${end}`)
    return true
  }

  async function release(end: End) {
    assert.ok(open.delete(end))
    if (end === 'clerk' && mode !== 'silent') await c.gate('flush')
    const failure = end === 'clerk' && jammed
    log.push(failure ? 'jam' : `close ${end}`)
    return failure
  }
  return { dial, release, signal: c.signal, log }
}
type Board = ReturnType<typeof switchboard>

// A pair of suspended generators specialized to one simultaneous wait.
// The first turn yields the dial operation. Only after both calls close
// can the two parties exchange the number and its written confirmation.
type Caller = { end: 'caller'; number: number }
type Clerk = { end: 'clerk'; word: string }
type Dial<T> = {
  message: T
  start: (signal: AbortSignal) => Promise<boolean>
  release: () => Promise<boolean>
}
const caller = { end: 'caller', number: 42 } as const
const clerk = { end: 'clerk', word: 'confirmed' } as const

function* subscriber<T extends Caller | Clerk>(board: Board, local: T) {
  try {
    const pending: Dial<T> = {
      message: local,
      start: (signal) => board.dial(local.end, signal),
      release: () => board.release(local.end),
    }
    const remote: T extends Caller ? Clerk : Caller = yield pending
    assert.notEqual(remote.end, local.end)
    board.log.push(`deliver ${local.end}`)
    return remote
  } finally {
    board.log.push(`finish ${local.end}`)
  }
}

function yeet(board: Board, a: Dial<Caller>, b: Dial<Clerk>) {
  function listen<T>(pending: Dial<T>) {
    return async function* (s: ScopeSignal) {
      const line = yield* acquire(() => pending, {
        async release(line) {
          return (await line.release()) ? left(jam) : right(undefined)
        },
      })
      if (!(await line.start(s))) return yield* left(gone)
      return line.message
    }
  }
  return scoped(board.signal, (s) => s.forkAll([listen(a), listen(b)]))
}

// Native control. A rejection has to stop the other call immediately,
// even if that call will only wake on abort. Join both finalizers.
async function native(
  board: Board,
  a: Dial<Caller>,
  b: Dial<Clerk>,
  route: Exclude<Route, 'yeet'>,
) {
  const sibling = new AbortController()
  const signal = AbortSignal.any([board.signal, sibling.signal])
  async function listen<T>(pending: Dial<T>) {
    try {
      await using _line = {
        async [Symbol.asyncDispose]() {
          if (await pending.release()) throw jam
        },
      }
      return (await pending.start(signal)) ? pending.message : undefined
    } catch (cause) {
      sibling.abort(cause)
      throw cause
    }
  }
  // Promise.allSettled alone cannot wake a clerk waiting for a caller
  // who left. Stop the other task as soon as abandonment is known.
  function watch<T>(job: Promise<T | undefined>) {
    return job.then((value) => {
      if (value === undefined && route !== 'orphan') sibling.abort(gone)
      return value
    })
  }
  const [x, y] = await Promise.allSettled([watch(listen(a)), watch(listen(b))])
  if (x.status === 'rejected') throw x.reason
  if (y.status === 'rejected' && y.reason !== jam) throw y.reason
  if (x.value && y.status === 'fulfilled' && y.value)
    return { _tag: 'Right', value: [x.value, y.value] } as const

  const primary = board.signal.aborted
    ? ({ _tag: 'Aborted', reason: board.signal.reason as unknown } as const)
    : sibling.signal.reason === gone
      ? gone
      : undefined
  if (y.status === 'fulfilled') {
    assert.ok(primary)
    return { _tag: 'Left', error: primary } as const
  }
  // An interrupted sibling's release crosses the join as a defect.
  return {
    _tag: 'Left',
    error: primary
      ? {
          _tag: 'Suppressed',
          error: primary,
          suppressed: [{ cause: { _tag: 'Rejected', cause: jam } }],
        }
      : { _tag: 'CleanupFailed', failures: [{ cause: jam }] },
  } as const
}

type Expected = Exit<typeof gone, [Caller, Clerk], typeof jam>
type Actual = Awaited<ReturnType<typeof yeet>>
const exact: [Actual, Expected] extends [Expected, Actual] ? true : false = true
assert.ok(exact)

function close(peer: Iterator<unknown, unknown, unknown>) {
  while (peer.return?.().done === false) {}
}

type Route = 'native' | 'yeet' | 'unchecked' | 'orphan'
async function call(board: Board, route: Route) {
  using peers = new DisposableStack()
  const a = subscriber(board, caller)
  const b = subscriber(board, clerk)
  peers.defer(() => close(a))
  peers.defer(() => close(b))
  const x = a.next()
  const y = b.next()
  assert.ok(!x.done && !y.done)
  const result =
    route !== 'yeet'
      ? await native(board, x.value, y.value, route)
      : (await yeet(board, x.value, y.value)).toJSON()
  if (result._tag === 'Right') {
    // A successful wait can arrive during shutdown. Check eligibility
    // at the last synchronous point before handing either message over.
    if (route !== 'unchecked' && board.signal.aborted)
      return {
        _tag: 'Left',
        error: { _tag: 'Aborted', reason: board.signal.reason as unknown },
      } as const
    const [request, answer] = result.value
    assert.deepEqual(b.next(request), { done: true, value: caller })
    assert.deepEqual(a.next(answer), { done: true, value: clerk })
  }
  return result
}

function night(route: Route) {
  return async (c: Controls) => {
    const mode = await c.choose.at('call', {
      talk: 'talk',
      leave: 'leave',
    } as const)
    const jammed = await c.choose.at('recorder', { clean: false, jam: true })
    const log: string[] = []
    const closing = await c.choose.at('office', { closing: true, open: false })
    const cancel = closing
      ? c.gate('cancel').then(() => {
          log.push('cancel')
          c.abort(stop)
        })
      : undefined
    const exit = await call(switchboard(c, mode, jammed, log), route)
    log.push('joined')
    await cancel
    return { exit, log, mode, jammed }
  }
}

// The serial C2 policy cannot start the second call. The scheduler
// reports quiescence and requests shutdown, so this test needs no timer.
const serialLog: string[] = []
const serial = await schedule(async (c) => {
  const board = switchboard(c, 'talk', false, serialLog)
  for (const end of ['caller', 'clerk'] as const) {
    try {
      if (!(await board.dial(end, c.signal))) return
    } finally {
      await board.release(end)
    }
  }
})
assert.ok(serial._tag === 'Left' && serial.error._tag === 'Blocked')
assert.deepEqual(serialLog, ['lift caller', 'stopped caller', 'close caller'])
console.log('Serial', serial.error._tag, serialLog)

// Lifting both receivers solves the start dependency. It cannot solve
// mutual silence. Both owners must still close both lines on shutdown.
for (const route of ['native', 'yeet'] as const) {
  const log: string[] = []
  const blocked = await schedule((c) =>
    call(switchboard(c, 'silent', false, log), route),
  )
  assert.ok(blocked._tag === 'Left' && blocked.error._tag === 'Blocked')
  assert.deepEqual(blocked.error.enabled, [])
  assert.deepEqual(log, [
    'lift caller',
    'lift clerk',
    'stopped caller',
    'stopped clerk',
    'close caller',
    'close clerk',
    'finish clerk',
    'finish caller',
  ])
}

console.log('Both waiting for hello · blocked and joined on shutdown')

const orphanLog: string[] = []
const orphan = await schedule((c) =>
  call(switchboard(c, 'leave', false, orphanLog), 'orphan'),
)
assert.ok(orphan._tag === 'Left' && orphan.error._tag === 'Blocked')
assert.equal(orphan.error.index, 1)
assert.deepEqual(orphanLog, [
  'lift caller',
  'lift clerk',
  'hang up',
  'close caller',
  'stopped clerk',
  'close clerk',
  'finish clerk',
  'finish caller',
])

console.log('Orphan', orphan.error._tag, orphanLog.join(' → '))

const diff = await compareSchedules(night('yeet'), night('unchecked'))
assert.ok(diff._tag === 'Left' && diff.error._tag === 'Violation')
const { error, outcome, replay } = diff.error
assert.ok('actual' in error && error._tag === 'Changed:exit')
assert.deepEqual(error.actual.exit, { _tag: 'Right', value: [caller, clerk] })
assert.deepEqual(outcome.exit, {
  _tag: 'Left',
  error: { _tag: 'Aborted', reason: stop },
})
const trace = error.actual.log
assert.deepEqual(trace, [
  'lift caller',
  'lift clerk',
  'heard clerk',
  'heard caller',
  'close caller',
  'cancel',
  'close clerk',
  'deliver clerk',
  'finish clerk',
  'deliver caller',
  'finish caller',
  'joined',
])
assert.deepEqual(
  outcome.log,
  trace.filter((event) => !event.startsWith('deliver ')),
)
const repaired = await schedule(night('native'), { replay })
assert.equal(repaired._tag, 'Right')
assert.deepEqual(repaired.value.outcome, outcome)
console.log('Unchecked', trace.join(' → '))
console.log('Replayed', outcome.log.join(' → '))

const audit = await checkSchedules(
  night('yeet'),
  ({ exit, mode, log, jammed }) => {
    const joined = log.indexOf('joined')
    const cancelled = log.includes('cancel') && log.indexOf('cancel') < joined
    const success = !cancelled && mode === 'talk' && !jammed
    const once = (event: string) => {
      const index = log.indexOf(event)
      assert.ok(index >= 0 && index < joined)
      assert.equal(log.lastIndexOf(event), index)
      return index
    }
    assert.deepEqual(log.slice(0, 2), ['lift caller', 'lift clerk'])
    const lastClose = Math.max(
      once('close caller'),
      once(jammed ? 'jam' : 'close clerk'),
    )
    assert.ok(!log.includes(jammed ? 'close clerk' : 'jam'))
    for (const end of ['caller', 'clerk']) {
      assert.ok(lastClose < once(`finish ${end}`))
      const delivery = `deliver ${end}`
      if (success) assert.ok(lastClose < once(delivery))
      else assert.ok(!log.includes(delivery))
    }
    if (mode === 'leave' && !cancelled) {
      assert.ok(once('hang up') < once('stopped clerk'))
    }
    const primary = cancelled
      ? { _tag: 'Aborted', reason: stop }
      : mode === 'leave'
        ? gone
        : undefined
    if (success)
      assert.deepEqual(exit, { _tag: 'Right', value: [caller, clerk] })
    else if (!jammed) assert.deepEqual(exit, { _tag: 'Left', error: primary })
    else if (!primary)
      assert.deepEqual(exit, {
        _tag: 'Left',
        error: { _tag: 'CleanupFailed', failures: [{ cause: jam }] },
      })
    else
      assert.deepEqual(exit, {
        _tag: 'Left',
        error: {
          _tag: 'Suppressed',
          error: primary,
          suppressed: [{ cause: { _tag: 'Rejected', cause: jam } }],
        },
      })
    return right(undefined)
  },
)
assert.deepEqual(audit, right({ runs: 40 }))
assert.deepEqual(await compareSchedules(night('native'), night('yeet')), audit)
console.log(
  audit.value.runs,
  'schedules agreed across native JavaScript and Yeet',
)
