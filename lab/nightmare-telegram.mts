import assert from 'node:assert/strict'

import { acquire, left, right, scoped, type Exit } from '../src/index.ts'
import {
  checkSchedules,
  compareSchedules,
  schedule,
  type Controls,
} from '../src/testing.ts'

// The scanner takes the page back as soon as the interrupt returns.
function scan<T>(interrupt: (bytes: Uint8Array) => T) {
  const page = new Uint8Array([78, 79, 87]) // NOW
  try {
    return interrupt(page)
  } finally {
    page.buffer.transfer()
  }
}

const late = await scan(async (bytes) => {
  const page = await Promise.resolve(bytes)
  return page.byteLength
})
assert.equal(late, 0)
assert.deepEqual(
  await scoped(async function* (s) {
    const page = yield* scan((bytes) => s.fork(() => right(bytes)))
    return page.byteLength
  }),
  right(0),
)

type Turn =
  | { kind: 'read'; reply: (bytes: Uint8Array) => Turn }
  | { kind: 'write'; text: string; reply: (accepted: number) => Turn }
  | { kind: 'done'; count: number }

function decode(bytes: Uint8Array) {
  assert.ok(bytes.byteLength && bytes.every((byte) => byte < 128))
  return String.fromCharCode(...bytes)
}

function checked(n: number, offered: string) {
  if (!Number.isInteger(n) || n < 1 || n > offered.length)
    throw new RangeError('Bad acknowledgement')
  return n
}

// Handwritten continuations. Each call returns before the next interrupt.
function offer(text: string, sent: number, close: () => void): Turn {
  if (!text) {
    close()
    return { kind: 'done', count: sent }
  }
  return {
    kind: 'write',
    text,
    reply(n) {
      return offer(text.slice(checked(n, text)), sent + n, close)
    },
  }
}

// The printer reserves one line from the first offer until completion
// or abandonment. Other telegrams may use it immediately afterwards.
type Reserve = () => Disposable
type Start = (reserve: Reserve) => { first: Turn; close: () => void }

// An ordinary return ends the block even though the printer still needs it.
function firstOffer(reserve: Reserve) {
  using _line = reserve()
  return offer('NOW', 0, () => {})
}
let released = false
const tooSoon = firstOffer(() => ({
  [Symbol.dispose]() {
    released = true
  },
}))
assert.equal(tooSoon.kind, 'write')
assert.ok(released)

function ordinary(reserve: Reserve) {
  let line: Disposable | undefined
  function close() {
    line?.[Symbol.dispose]()
    line = undefined
  }
  const first: Turn = {
    kind: 'read',
    reply(bytes) {
      const text = decode(bytes)
      line = reserve()
      return offer(text, 0, close)
    },
  }
  return { first, close }
}

// A single TNext. Narrow it inside the extracted question, once per site.
type Answer =
  | { kind: 'page'; bytes: Uint8Array }
  | { kind: 'ack'; count: number }

function* read() {
  const answer: Answer = yield { kind: 'read' } as const
  if (answer.kind !== 'page') throw new Error('Expected a page')
  return decode(answer.bytes)
}

function* write(text: string) {
  const answer: Answer = yield { kind: 'write', text } as const
  if (answer.kind !== 'ack') throw new Error('Expected an acknowledgement')
  return checked(answer.count, text)
}

function* sendAll(text: string, reserve: Reserve) {
  using _line = reserve()
  let sent = 0
  while (sent < text.length) sent += yield* write(text.slice(sent))
  return sent
}

function* relay(reserve: Reserve) {
  const text = yield* read()
  return yield* sendAll(text, reserve)
}

function replies(reserve: Reserve) {
  const source = relay(reserve)
  function publish(step: ReturnType<typeof source.next>): Turn {
    if (step.done) return { kind: 'done', count: step.value }
    const q = step.value
    if (q.kind === 'read')
      return {
        kind: q.kind,
        reply: (bytes) => publish(source.next({ kind: 'page', bytes })),
      }
    return {
      kind: q.kind,
      text: q.text,
      reply: (count) => publish(source.next({ kind: 'ack', count })),
    }
  }
  return {
    first: publish(source.next()),
    close() {
      source.return(0)
    },
  }
}

// The host must return the next command on the same stack. The interrupt
// handler captures the issued command, not just its opcode.
function connect(start: Start, log: string[] = [], checkIdentity = true) {
  const { first, close } = start(() => ({
    [Symbol.dispose]() {
      log.push('free line')
    },
  }))
  assert.equal(first.kind, 'read')
  let current = scan(first.reply)
  let closed = false
  function ticket() {
    const issued = current
    assert.equal(issued.kind, 'write')
    return {
      text: issued.text,
      ack(count: number) {
        if (closed || current.kind !== 'write') return
        if (checkIdentity && issued !== current) return
        current = current.reply(count)
        return current.kind === 'done' ? current.count : undefined
      },
    }
  }
  return {
    ticket,
    close() {
      closed = true
      close()
    },
  }
}

// The generator's union allows this crossed answer. The suspended read
// rejects it before any command can reach the printer.
const crossed = relay(() => assert.fail('Unexpected reservation'))
crossed.next()
assert.throws(() => crossed.next({ kind: 'ack', count: 1 }), /Expected a page/)

for (const start of [ordinary, replies]) {
  for (const counts of [[1, 1, 1], [1, 2], [2, 1], [3]]) {
    const log: string[] = []
    const port = connect(start, log)
    let sent = 0
    for (const count of counts) {
      assert.deepEqual(log, [])
      const job = port.ticket()
      assert.equal(job.text, 'NOW'.slice(sent))
      sent += count
      assert.equal(job.ack(count), sent === 3 ? 3 : undefined)
    }
    assert.deepEqual(log, ['free line'])
    port.close()
    assert.deepEqual(log, ['free line'])
  }
  for (const n of [0, -1, 0.5, 4]) {
    const port = connect(start)
    assert.throws(() => port.ticket().ack(n), RangeError)
    port.close()
  }
  const log: string[] = []
  const port = connect(start, log)
  const pending = port.ticket()
  port.close()
  assert.equal(pending.ack(3), undefined)
  assert.deepEqual(log, ['free line'])
}

const paper = { _tag: 'OutOfPaper' } as const
const jam = { _tag: 'Jam' } as const

function night(start: Start, checkIdentity = true) {
  return async (c: Controls) => {
    const empty = await c.choose.at('roll', { empty: true, full: false })
    const jammed = await c.choose.at('flush', { clean: false, stuck: true })
    const log: string[] = []
    let printed = ''
    const events: Promise<void>[] = []
    const result = await scoped(c.signal, async function* (s) {
      const port = yield* acquire(() => connect(start, log, checkIdentity), {
        release(port) {
          port.close()
          log.push('close')
          return right(undefined)
        },
      })
      const first = port.ticket()
      printed += first.text.slice(0, 1)
      first.ack(1)
      const second = port.ticket()
      printed += second.text.slice(0, 1)
      second.ack(1)
      const last = port.ticket()
      function deliver(job: typeof last, count: number) {
        if (s.aborted) return
        if (job.ack(count) === 3) log.push('erase')
      }
      const again = c.gate('again').then(() => {
        log.push('duplicate')
        deliver(second, 1)
      })
      const cancel = c.gate('cancel').then(() => {
        log.push('cancel')
        c.abort('closing time')
      })
      events.push(again, cancel)
      const accepted = yield* s.fork(async function* (child) {
        yield* acquire(() => last.text, {
          async release() {
            await c.gate('flush')
            log.push(jammed ? 'jam' : 'flushed')
            return jammed ? left(jam) : right(undefined)
          },
        })
        await c.gate('wire')
        child.throwIfAborted()
        if (empty) return yield* left(paper)
        printed += last.text
        return 1
      })
      s.throwIfAborted()
      deliver(last, accepted)
      return printed
    })
    type Expected = Exit<typeof paper, string, typeof jam>
    const exact: [typeof result, Expected] extends [Expected, typeof result]
      ? true
      : false = true
    assert.ok(exact)
    await Promise.all(events)
    return { result: result.toJSON(), printed, log }
  }
}

const diff = await compareSchedules(night(replies), night(replies, false))
assert.ok(diff._tag === 'Left' && diff.error._tag === 'Violation')
const { error, outcome, replay } = diff.error
assert.ok('actual' in error)
assert.equal(error._tag, 'Changed:log')
assert.equal(outcome.printed, 'NO')
assert.equal(error.actual.printed, outcome.printed)
assert.deepEqual(outcome.result, {
  _tag: 'Left',
  error: { _tag: 'Aborted', reason: 'closing time' },
})
assert.deepEqual(error.actual.result, outcome.result)
assert.deepEqual(outcome.log, [
  'duplicate',
  'cancel',
  'flushed',
  'free line',
  'close',
])
assert.deepEqual(error.actual.log, [
  'duplicate',
  'free line',
  'erase',
  'cancel',
  'flushed',
  'close',
])
const broken = await schedule(night(ordinary, false), { replay })
assert.equal(broken._tag, 'Right')
assert.deepEqual(broken.value.outcome, error.actual)
console.log('Opcode only', error.actual.printed, error.actual.log)
console.log('Same command', outcome.printed, outcome.log)

const audit = await checkSchedules(
  night(replies),
  ({ result, printed, log }) => {
    assert.equal(
      log.filter((e) => e === 'erase').length,
      result._tag === 'Right' ? 1 : 0,
    )
    assert.equal(log.filter((e) => e === 'close').length, 1)
    assert.equal(log.filter((e) => e === 'free line').length, 1)
    const flush = log.indexOf(log.includes('jam') ? 'jam' : 'flushed')
    assert.ok(flush >= 0 && flush < log.indexOf('free line'))
    assert.ok(log.indexOf('free line') < log.indexOf('close'))
    if (log.includes('erase')) {
      assert.ok(log.includes('flushed'))
      assert.equal(printed, 'NOW')
      assert.ok(log.indexOf('free line') < log.indexOf('erase'))
      assert.ok(log.indexOf('erase') < log.indexOf('cancel'))
    }
    if (log.includes('jam')) {
      assert.equal(result._tag, 'Left')
      assert.ok(
        result.error._tag === 'Suppressed' ||
          result.error._tag === 'CleanupFailed',
      )
      const incidents =
        result.error._tag === 'CleanupFailed'
          ? result.error.failures
          : result.error.suppressed
      const causes = incidents.map(({ cause }) =>
        cause._tag === 'Rejected' ? cause.cause : cause,
      )
      assert.deepEqual(causes, [jam])
    }
    return right(undefined)
  },
)
assert.deepEqual(audit, right({ runs: 48 }))
assert.deepEqual(await compareSchedules(night(ordinary), night(replies)), audit)
console.log(audit.value.runs, 'schedules agreed across callbacks and replies')
