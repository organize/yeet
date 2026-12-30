import assert from 'node:assert/strict'

import {
  acquire,
  cleanupFailed,
  left,
  right,
  scoped,
  suppressed,
  type Exit,
} from '../src/index.ts'
import {
  checkSchedules,
  compareSchedules,
  type Controls,
} from '../src/testing.ts'

// The type benchmark checks the same programs in isolation.
// #region visit
type Visit = {
  signal: AbortSignal
  gate: (label: string) => Promise<void>
  log: string[]
  refuse: boolean
  jammed: boolean
  decline: boolean
}

const busy = { _tag: 'Busy' } as const
const jam = { _tag: 'Jam' } as const
const declined = { _tag: 'Declined' } as const
// #endregion

// #region native
// Handwritten control flow for this office only. The three gates always
// resolve. There is one printer to flush and no concurrent work to join.
async function native({ signal, gate, log, refuse, jammed, decline }: Visit) {
  log.push('offer')
  try {
    try {
      await gate('stamp')
    } finally {
      await gate('flush')
      log.push(jammed ? 'jam' : 'flushed')
    }
    const stopped = signal.aborted
      ? ({ _tag: 'Aborted', reason: signal.reason as unknown } as const)
      : undefined
    if (jammed) {
      const primary = stopped ?? (refuse ? busy : undefined)
      if (primary) {
        // Cancellation interrupted delivery of the printer's failed release.
        const cause = stopped
          ? ({ _tag: 'Rejected', cause: jam } as const)
          : jam
        return {
          _tag: 'Left',
          error: {
            _tag: 'Suppressed',
            error: primary,
            suppressed: [{ cause }],
          },
        } as const
      }
      return {
        _tag: 'Left',
        error: { _tag: 'CleanupFailed', failures: [{ cause: jam }] },
      } as const
    }
    if (stopped || refuse)
      return { _tag: 'Left', error: stopped ?? busy } as const

    const stamp = { serial: 'Ada'.length }
    log.push('stamped')
    await gate('bank')
    if (signal.aborted)
      return {
        _tag: 'Left',
        error: { _tag: 'Aborted', reason: signal.reason as unknown },
      } as const
    if (decline) return { _tag: 'Left', error: declined } as const
    log.push('paid')
    return {
      _tag: 'Right',
      value: { stamp, receipt: { paid: stamp.serial } },
    } as const
  } finally {
    log.push('close')
  }
}
// #endregion

// #region tasks
function tasks({ gate, log, refuse, jammed, decline }: Visit) {
  function print(name: string) {
    return async function* () {
      yield* acquire(() => name, {
        async release() {
          await gate('flush')
          log.push(jammed ? 'jam' : 'flushed')
          return jammed ? left(jam) : right(undefined)
        },
      })
      await gate('stamp')
      if (refuse) return yield* left(busy)
      return { serial: name.length }
    }
  }

  function pay(serial: number) {
    return async () => {
      await gate('bank')
      return decline ? left(declined) : right({ paid: serial })
    }
  }

  return { print, pay }
}
// #endregion

// #region direct
function direct(visit: Visit) {
  const { signal, log } = visit
  const { print, pay } = tasks(visit)
  return scoped(signal, async function* (s) {
    try {
      log.push('offer')
      const stamp = yield* s.fork(print('Ada'))
      s.throwIfAborted()
      log.push('stamped')
      const receipt = yield* s.fork(pay(stamp.serial))
      s.throwIfAborted()
      log.push('paid')
      return { stamp, receipt }
    } finally {
      log.push('close')
    }
  })
}
// #endregion

// #region questions
type Stamp = { serial: number }
type Receipt = { paid: number }
type Desks = {
  passport: { input: string; answer: Stamp }
  invoice: { input: number; answer: Receipt }
}

// Every yield accepts the same kind of reply. Each desk alone knows the
// payload type. Identity distinguishes even two visits to the same desk.
const seal = Symbol('reply')
type Reply = { readonly [seal]: true }

function desk<K extends keyof Desks>(kind: K) {
  return function* (input: Desks[K]['input']) {
    type Answer = Desks[K]['answer']
    let answer: (Reply & { value: Answer }) | undefined
    let open = true
    function reply(value: Answer): Reply {
      if (!open) throw new TypeError('Desk closed')
      if (answer) throw new TypeError('Already answered')
      answer = Object.freeze({ [seal]: true as const, value })
      return answer
    }
    try {
      const delivered: Reply = yield { kind, input, reply }
      if (!answer || delivered !== answer) throw new TypeError('Wrong reply')
      return answer.value
    } finally {
      open = false
    }
  }
}

const passport = desk('passport')
const invoice = desk('invoice')

function* clerk(name: string) {
  return yield* passport(name)
}

// #endregion

// #region replies
async function* office(log: string[]) {
  try {
    log.push('offer')
    const stamp = yield* clerk('Ada')
    log.push('stamped')
    const receipt = yield* invoice(stamp.serial)
    log.push('paid')
    return { stamp, receipt }
  } finally {
    log.push('close')
  }
}

// Calling return once can leave a source suspended inside a finalizer.
// Never use next() here. It would send a reply during shutdown.
async function close(source: AsyncIterator<unknown, unknown>) {
  while ((await source.return?.())?.done === false) {}
}

function replies(visit: Visit, guard = true) {
  const { signal, log } = visit
  const { print, pay } = tasks(visit)

  return scoped(signal, async function* (s) {
    const source = yield* acquire(() => office(log), close)
    function resume<T>(reply: (value: T) => Reply, value: NoInfer<T>) {
      // A child can finish successfully while its parent is cancelling.
      if (guard) s.throwIfAborted()
      return source.next(reply(value))
    }
    let step = await source.next()
    while (!step.done) {
      s.throwIfAborted()
      const q = step.value
      step =
        q.kind === 'passport'
          ? await resume(q.reply, yield* s.fork(print(q.input)))
          : await resume(q.reply, yield* s.fork(pay(q.input)))
    }
    return step.value
  })
}
// #endregion

// The two tasks still run asynchronously. Only the producer, its cursor
// and its close path change. Keep the two loops separate for measurement.
// #region syncReplies
function* syncOffice(log: string[]) {
  try {
    log.push('offer')
    const stamp = yield* clerk('Ada')
    log.push('stamped')
    const receipt = yield* invoice(stamp.serial)
    log.push('paid')
    return { stamp, receipt }
  } finally {
    log.push('close')
  }
}

function syncClose(source: Iterator<unknown, unknown>) {
  while (source.return?.().done === false) {}
}

function syncReplies(visit: Visit) {
  const { signal, log } = visit
  const { print, pay } = tasks(visit)
  return scoped(signal, async function* (s) {
    const source = yield* acquire(() => syncOffice(log), syncClose)
    function resume<T>(reply: (value: T) => Reply, value: NoInfer<T>) {
      s.throwIfAborted()
      return source.next(reply(value))
    }
    let step = source.next()
    while (!step.done) {
      s.throwIfAborted()
      const q = step.value
      step =
        q.kind === 'passport'
          ? resume(q.reply, yield* s.fork(print(q.input)))
          : resume(q.reply, yield* s.fork(pay(q.input)))
    }
    return step.value
  })
}
// #endregion

// A native pull can start the machine without an answer. After that even
// next() with no argument must fail before any further document is issued.
const book = office([])
const first = await book.next()
assert.ok(!first.done && first.value.kind === 'passport')
const start = first.value
const stamp = start.reply({ serial: 7 })
assert.throws(() => start.reply({ serial: 8 }), /Already answered/)
const second = await book.next(stamp)
assert.ok(!second.done && second.value.kind === 'invoice')
const finish = second.value
const paid = finish.reply({ paid: 7 })
assert.deepEqual(await book.next(paid), {
  done: true,
  value: { stamp: { serial: 7 }, receipt: { paid: 7 } },
})

// Run the negative type checks against closed desks. No second reply
// should be possible even for a JavaScript caller.
assert.throws(() => {
  // @ts-expect-error a payment receipt cannot answer a passport request
  start.reply({ paid: 7 })
}, /Desk closed/)
assert.throws(() => {
  // @ts-expect-error a stamp cannot answer an invoice
  finish.reply({ serial: 7 })
}, /Desk closed/)

const stale = office([])
const visit = await stale.next()
assert.ok(!visit.done && visit.value.kind === 'passport')
const repeat = visit.value
repeat.reply({ serial: 7 })
await assert.rejects(stale.next(stamp), /Wrong reply/)
assert.throws(() => repeat.reply({ serial: 7 }), /Desk closed/)
const missing = office([])
await missing.next()
await assert.rejects(missing.next(), /Wrong reply/)

// The night clerk asks for one more stamp during shutdown. A single
// return leaves the outer finalizer suspended. Resuming would issue it.
async function* nightClerk(log: string[]) {
  try {
    try {
      yield* clerk('Ada')
    } finally {
      log.push('last request')
      yield* clerk('Ghost')
      log.push('extra stamp')
    }
  } finally {
    log.push('closed')
  }
}
const shutdown: string[] = []
const refused = await scoped(async function* () {
  const source = yield* acquire(() => nightClerk(shutdown), close)
  assert.equal((await source.next()).done, false)
  return yield* left(busy)
})
assert.deepEqual(refused, left(busy))
assert.deepEqual(shutdown, ['last request', 'closed'])

type Manifest = { stamp: Stamp; receipt: Receipt }
type Expected = Exit<typeof busy | typeof declined, Manifest, typeof jam>
type Same<A, B> = 0 extends 1 & A ? false : [A, B] extends [B, A] ? true : false
type Source = ReturnType<typeof office>
type Final =
  Source extends AsyncGenerator<unknown, infer R, unknown> ? R : never
const manifestType: Same<Final, Manifest> = true
const exitType: Same<Awaited<ReturnType<typeof replies>>, Expected> = true
const directType: Same<Awaited<ReturnType<typeof direct>>, Expected> = true
const syncType: Same<Awaited<ReturnType<typeof syncReplies>>, Expected> = true
assert.ok(syncType)
assert.ok(directType)
assert.ok(manifestType)
assert.ok(exitType)

const ready = { refuse: false, jammed: false, decline: false }
for (const [plan, expected] of [
  [ready, right({ stamp: { serial: 3 }, receipt: { paid: 3 } })],
  [{ ...ready, refuse: true }, left(busy)],
  [{ ...ready, jammed: true }, left(cleanupFailed([jam]))],
  [{ ...ready, refuse: true, jammed: true }, left(suppressed(busy, [jam]))],
  [{ ...ready, decline: true }, left(declined)],
] as const) {
  const log: string[] = []
  const visit = {
    ...plan,
    signal: new AbortController().signal,
    gate: async () => {},
    log,
  }
  assert.deepEqual(await replies(visit), expected)
  for (const run of [native, direct, syncReplies]) {
    const events: string[] = []
    const result = await run({ ...visit, log: events })
    assert.deepEqual(
      'toJSON' in result ? result.toJSON() : result,
      expected.toJSON(),
    )
    assert.deepEqual(events, log)
  }
  assert.deepEqual(log, [
    'offer',
    plan.jammed ? 'jam' : 'flushed',
    ...(!plan.refuse && !plan.jammed
      ? ['stamped', ...(plan.decline ? [] : ['paid'])]
      : []),
    'close',
  ])
}

const routes = {
  native,
  direct,
  syncReplies,
  guarded: replies,
  unchecked: (visit: Visit) => replies(visit, false),
}

function night(route: keyof typeof routes) {
  return async (c: Controls) => {
    const refuse = await c.choose.at('printer', { open: false, busy: true })
    const jammed = await c.choose.at('flush', { clean: false, stuck: true })
    const decline = await c.choose.at('payment', {
      paid: false,
      declined: true,
    })
    const log: string[] = []
    const cancel = c.gate('cancel').then(() => {
      log.push('cancel')
      c.abort('closing time')
    })
    const result = await routes[route]({
      signal: c.signal,
      gate: c.gate,
      refuse,
      jammed,
      decline,
      log,
    })
    await cancel
    // Compare the entire exit without comparing class prototypes.
    return { result: 'toJSON' in result ? result.toJSON() : result, log }
  }
}

const diff = await compareSchedules(night('guarded'), night('unchecked'))
assert.ok(diff._tag === 'Left' && diff.error._tag === 'Violation')
const { error, outcome } = diff.error
assert.ok('actual' in error)
assert.equal(error._tag, 'Changed:log')
assert.deepEqual(outcome.result, error.actual.result)
assert.deepEqual(outcome.log, ['offer', 'cancel', 'flushed', 'close'])
assert.deepEqual(error.actual.log, [
  'offer',
  'cancel',
  'flushed',
  'stamped',
  'close',
])
console.log('Unchecked', error.actual.log)
console.log('Guarded', outcome.log)

const audit = await checkSchedules(night('guarded'), ({ result, log }) => {
  const cancelled = log.indexOf('cancel')
  assert.equal(log.filter((entry) => entry === 'close').length, 1)
  assert.ok(log.indexOf('stamped') < cancelled)
  assert.ok(log.indexOf('paid') < cancelled)
  if (log.includes('stamped')) {
    assert.ok(log.includes('flushed'))
    assert.ok(log.indexOf('flushed') < log.indexOf('stamped'))
  }
  assert.equal(log.includes('paid'), result._tag === 'Right')
  if (log.includes('jam')) {
    assert.equal(result._tag, 'Left')
    assert.ok(
      result.error._tag === 'CleanupFailed' ||
        result.error._tag === 'Suppressed',
    )
  }
  return right(undefined)
})
assert.deepEqual(audit, right({ runs: 26 }))
for (const route of ['direct', 'native', 'syncReplies'] as const) {
  assert.deepEqual(
    await compareSchedules(night(route), night('guarded')),
    audit,
  )
}
console.log(audit.value.runs, 'schedules agreed across all four routes')

if (process.argv.includes('--bench')) {
  const { measure } = await import('../bench/passport.ts')
  const signal = new AbortController().signal
  const gate = async () => {}
  for (const [path, plan] of [
    ['success', ready],
    ['busy+jam', { ...ready, refuse: true, jammed: true }],
  ] as const) {
    const variants = [native, direct, syncReplies, replies]
    if (process.argv.includes('--reverse')) variants.reverse()
    for (const run of variants) {
      await measure(run.name, path, (log) =>
        run({ ...plan, signal, gate, log }),
      )
    }
  }
}
