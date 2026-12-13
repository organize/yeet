import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { setImmediate } from 'node:timers/promises'

import {
  attempt,
  deadline,
  either,
  ensure,
  exitSchema,
  left,
  recover,
  rejected,
  retry,
  right,
  scoped,
  suppressed,
  validate,
  type Aborted,
  type Either,
  type ScopeSignal,
} from '../src/index.ts'
import { ndjson, sse, type StreamError } from '../src/stream.ts'

// The Last Ferry to Yesterday
//
// The International Date Line Ferry sells a second New Year's Eve.
// This year the crossing was cancelled. Two passengers have been paid.
// The purser has one receipt. On the terminal, a yellow sticky note.
//
//   Start again from the top. Mind the second passenger.
//
// Replay a single shift with node examples/nightmare-vii.mts recall/312/123

const selectedSchedule = process.argv[2]
const sailing = 'NYE-2'
const passengerCount = 64
const firstTicketId = 9_007_199_254_740_992n

type Ticket = { id: string; cents: number }
type SeatOrder = readonly [number, number, number]
type Stop = 'recall' | 'disconnect' | 'silence'
type Incident = { stop: Stop; releaseOrder: SeatOrder }

const fareInCents = (seat: number) => 1_200 + seat
const ticketId = (seat: number) => String(firstTicketId + BigInt(seat))

const expectedRefunds = new Map(
  Array.from(
    { length: passengerCount },
    (_, seat) => [ticketId(seat), fareInCents(seat)] as const,
  ),
)

// The first four passengers each have a part to play in the shutdown.
const ticketIds = {
  filedReceipt: ticketId(0),
  lostReceipt: ticketId(1),
  lateConnection: ticketId(2),
  stuckDrawer: ticketId(3),
}

// The bank survives a crash. A statement records every actual transfer,
// so overwriting a map entry cannot conceal a duplicate payment.
function openBooks() {
  return {
    bank: new Map<string, number>(),
    statement: [] as Ticket[],
    journal: new Map<string, number>(),
  }
}

type Books = ReturnType<typeof openBooks>

// The manifest starts with two pieces of correspondence from the union.
function printManifest(manifestOrder: SeatOrder) {
  const seats = [
    0,
    ...manifestOrder,
    ...Array.from({ length: passengerCount - 4 }, (_, i) => i + 4),
  ]

  const lines = [
    '{unpaid overtime}',
    '{"id":0,"cents":-1}',
    ...seats.map(
      (seat) =>
        `{"id":${ticketId(seat)},"cents":${fareInCents(seat)},"ship":"⛴"}`,
    ),
  ]

  return lines.map((line) => Buffer.from(`${line}\n`))
}

function validateTicket(row: unknown) {
  const fields = typeof row === 'object' && row !== null ? row : {}
  const id = 'id' in fields ? fields.id : undefined
  const cents = 'cents' in fields ? fields.cents : undefined

  return validate(function* (check) {
    yield* check(
      ensure(
        typeof id === 'string' && expectedRefunds.has(id),
        () => 'UnknownTicket' as const,
      ),
    )

    yield* check(
      ensure(typeof cents === 'number' && cents > 0, () => 'BadFare' as const),
    )

    return { id: String(id), cents: Number(cents) }
  })
}

// Each shift starts with a fresh crew. Only the books survive until morning.
function startShift(
  books: Books,
  manifestOrder: SeatOrder,
  scenario?: Incident | 'dispute',
) {
  const lines = printManifest(manifestOrder)
  const incident = scenario === 'dispute' ? undefined : scenario

  return {
    books,
    manifestOrder,
    incident,
    dispute: scenario === 'dispute',
    officeOpen: true,
    closed: [] as string[],

    lines,
    copied: lines.map(() => Promise.withResolvers<void>()),
    linesRead: 0,
    linesArchived: 0,
    peakLag: 0,

    quarantined: [] as string[],
    activeWorkers: 0,
    peakWorkers: 0,
    skippedReceipts: 0,
    bankCalls: 0,

    connections: {
      opened: [] as string[],
      used: [] as string[],
      released: [] as string[],
      releaseGates: new Map(
        manifestOrder.map((seat) => [
          ticketId(seat),
          Promise.withResolvers<void>(),
        ]),
      ),
    },

    request: new AbortController(),
    passengersReady: new Set<string>(),
    dispatchReady: Promise.withResolvers<void>(),
  }
}

type Shift = ReturnType<typeof startShift>

// Dispatch waits for one filed receipt and three workers inside the bank.
function reportReady(shift: Shift, id: string) {
  shift.passengersReady.add(id)
  if (shift.passengersReady.size === 4) shift.dispatchReady.resolve()
}

// Never accept a duplicate as proof that the right amount was paid.
function issueCredit(books: Books, ticket: Ticket) {
  const { id, cents } = ticket
  const prior = books.bank.get(id)

  if (prior !== undefined) {
    return left({ _tag: 'AlreadyPaid', id, cents: prior })
  }

  books.bank.set(id, cents)
  books.statement.push(ticket)
  return right(ticket)
}

function reconcile(books: Books, ticket: Ticket) {
  return recover(issueCredit(books, ticket), {
    AlreadyPaid: (prior) =>
      either(function* () {
        yield* ensure(prior.cents === ticket.cents, () => ({
          _tag: 'DisputedFare',
          id: prior.id,
          paid: prior.cents,
          due: ticket.cents,
        }))

        return ticket
      }),
  })
}

// The bank credits the account before the cable goes. Retrying the same
// ticket must recover that payment, even if the purser never saw it.
function requestRefund(shift: Shift, ticket: Ticket) {
  assert.ok(shift.officeOpen)
  shift.bankCalls++

  const firstPayment = !shift.books.bank.has(ticket.id)
  const reply = reconcile(shift.books, ticket)

  if (
    ticket.id === ticketIds.lostReceipt &&
    firstPayment &&
    reply._tag === 'Right'
  ) {
    throw 'Cable cut'
  }

  return reply
}

// The three connections close in the order chosen by the replay.
// The two broken ones must still appear in manifest order in the report.
async function releaseInOrder(shift: Shift, incident: Incident, id: string) {
  const { releaseGates, released } = shift.connections

  await releaseGates.get(id)!.promise
  released.push(id)

  const nextSeat = incident.releaseOrder[released.length]
  if (nextSeat !== undefined) releaseGates.get(ticketId(nextSeat))!.resolve()
}

function bankConnection(shift: Shift, id: string, attemptNumber: number) {
  const { closed, connections, incident } = shift
  const name = `${id}#${attemptNumber}`

  if (attemptNumber > 1) assert.ok(closed.includes(`${id}#1`))

  const opensAfterAbort = incident && id === ticketIds.lateConnection
  const heldUntilAbort =
    incident &&
    ((id === ticketIds.lostReceipt && attemptNumber === 2) ||
      id === ticketIds.stuckDrawer)

  async function open(child: AbortSignal) {
    if (opensAfterAbort) {
      reportReady(shift, id)
      await once(child, 'abort')
    }

    assert.ok(shift.officeOpen)
    connections.opened.push(name)
    return name
  }

  async function release(handle: string) {
    if (
      incident &&
      (heldUntilAbort || opensAfterAbort) &&
      shift.passengersReady.size === 4
    ) {
      await releaseInOrder(shift, incident, id)
    }

    assert.ok(shift.officeOpen)
    closed.push(handle)

    if (heldUntilAbort) {
      throw id === ticketIds.lostReceipt
        ? 'Receipt spool jammed'
        : 'Cash drawer stuck'
    }
  }

  return { open, release, heldUntilAbort }
}

async function pay(shift: Shift, ticket: Ticket, owner: ScopeSignal) {
  let attemptNumber = 0

  return retry(
    { signal: owner, attempts: 3, on: ['ReceiptLost'] },
    async function* ({ signal }) {
      const connection = bankConnection(shift, ticket.id, ++attemptNumber)
      const handle = yield* signal.acquire(connection.open, connection.release)
      shift.connections.used.push(handle)

      if (connection.heldUntilAbort) {
        reportReady(shift, ticket.id)
        await once(signal, 'abort')
      }

      signal.throwIfAborted()

      const receipt = yield* attempt(
        () => requestRefund(shift, ticket),
        (cause) =>
          cause === 'Cable cut' ? { _tag: 'ReceiptLost' } : rejected(cause),
      )

      return yield* receipt
    },
  )
}

// One roll of paper, two desks. The archivist keeps even the bad news.
async function* readManifest(shift: Shift) {
  try {
    for (const line of shift.lines) {
      shift.linesRead++
      shift.peakLag = Math.max(
        shift.peakLag,
        shift.linesRead - shift.linesArchived,
      )
      yield line
    }
  } finally {
    shift.closed.push('manifest')
  }
}

async function archive(shift: Shift, rows: AsyncIterable<Buffer>) {
  const audit = createHash('sha256')

  try {
    for await (const row of rows) {
      if (shift.linesArchived === 2 && !shift.dispute) {
        // The archivist goes for a stamp. Two more lines fit in the tray.
        await setImmediate()
        assert.equal(shift.linesRead, 5)
        assert.equal(shift.bankCalls, 0)
      }

      audit.update(row)
      shift.copied[shift.linesArchived++]!.resolve()
    }

    return audit.digest('hex')
  } finally {
    shift.closed.push('archive')
  }
}

// A refund requires a quote from either register and a stamped copy
// of this exact row. The quay office is, regrettably, underwater.
async function quoteFare(registers: ScopeSignal, id: string) {
  return registers.forkFirst([
    () => left({ _tag: 'OfficeSubmerged' }),
    () => right(expectedRefunds.get(id)),
  ])
}

async function waitForStamp(shift: Shift, index: number, signal: ScopeSignal) {
  const stamp = shift.copied[index]!
  signal.addEventListener('abort', () => stamp.resolve(), { once: true })

  await stamp.promise
  signal.throwIfAborted()
  return right(index)
}

type ManifestRow = Either<Aborted | StreamError, unknown>

async function processClaim(
  shift: Shift,
  row: ManifestRow,
  worker: ScopeSignal,
  index: number,
) {
  return scoped(worker, async function* ({ signal }) {
    if (row._tag === 'Left') {
      if (row.error._tag !== 'ParseError') return row

      shift.quarantined.push('Syntax')
      return undefined
    }

    const checked = validateTicket(row.value)
    if (checked._tag === 'Left') {
      if (checked.error.some((reason) => typeof reason !== 'string'))
        return checked

      shift.quarantined.push(checked.error.map(String).join('+'))
      return undefined
    }

    const ticket = checked.value
    if (shift.books.journal.has(ticket.id)) {
      shift.skippedReceipts++
      return undefined
    }

    shift.activeWorkers++
    shift.peakWorkers = Math.max(shift.peakWorkers, shift.activeWorkers)

    try {
      const [quote] = yield* await signal.forkAll([
        async (registers) => quoteFare(registers, ticket.id),
        async (owner) => waitForStamp(shift, index, owner),
      ])

      yield* ensure(quote === ticket.cents, () => ({
        _tag: 'ForgedFare',
        id: ticket.id,
      }))

      assert.ok(shift.linesArchived > index)
      return yield* await pay(shift, ticket, signal)
    } finally {
      shift.activeWorkers--
    }
  })
}

async function refundDesk(
  shift: Shift,
  rows: AsyncIterable<Buffer>,
  branch: ScopeSignal,
) {
  return scoped(branch, async function* ({ signal }) {
    const claims = ndjson(rows, {
      signal,
      fatal: true,
      maxLineBytes: 128,
      reviver(field, value, context) {
        // The first two ticket numbers round to the same JavaScript number.
        return field === 'id' ? context.source : value
      },
    })

    const jobs = signal.forkEach(
      claims,
      { concurrency: 3 },
      async (row, worker, index) => processClaim(shift, row, worker, index),
    )

    for await (const { result } of jobs) {
      const receipt = yield* result
      if (!receipt) continue

      assert.ok(shift.officeOpen)
      shift.books.journal.set(receipt.id, receipt.cents)

      if (receipt.id === ticketIds.filedReceipt) reportReady(shift, receipt.id)
    }

    return shift.books.journal.size
  })
}

// Dispatch has two independent wires. Both must get a turn. A bulletin
// cancelling last year's sailing is still circulating on both.
async function watchHarbour(shift: Shift, parent: ScopeSignal, stop: Stop) {
  const { dispatchReady, request, closed } = shift
  const liveChannel = stop === 'disconnect' ? 'fax' : 'radio'

  return scoped(parent, async function* ({ signal }) {
    async function* wire(name: string, owner: AbortSignal) {
      try {
        yield Buffer.from('event: harbour\r\nid: NYE-')
        yield Buffer.from('1\r\ndata: recall\r\n\r\n')

        await dispatchReady.promise
        if (owner.aborted) return

        if (name === liveChannel) {
          yield Buffer.from(`event: harbour\nid: ${sailing}\ndata: `)
          yield Buffer.from(`${stop}\n\n`)
        }

        await once(owner, 'abort')
      } finally {
        closed.push(name)
      }
    }

    const feed = (name: string) => (owner: AbortSignal) =>
      sse(wire(name, owner), { signal: owner })

    const staleChannels = new Set<string>()

    for await (const [name, packet] of signal.select({
      fax: feed('fax'),
      radio: feed('radio'),
    })) {
      const message = yield* packet

      if (message.id !== sailing) {
        staleChannels.add(name)
        continue
      }

      assert.equal(staleChannels.size, 2)

      if (message.data === 'disconnect') {
        request.abort('Purser went ashore')
        return
      }

      if (message.data === 'silence') {
        // A real timer against a peer that can only wake on cancellation.
        return yield* await deadline(
          { signal, ms: 1 },
          async function* ({ signal: clock }) {
            await once(clock, 'abort')
            return yield* right(undefined)
          },
        )
      }

      return left({ _tag: 'SailingRecalled', sailing })
    }

    return undefined
  })
}

// The purser closes the office last. Even the safe has an opinion.
async function runShift(shift: Shift) {
  const { request, dispatchReady, incident } = shift

  return deadline(
    { ms: 5_000, signal: request.signal },
    async function* ({ signal }) {
      signal.addEventListener('abort', () => dispatchReady.resolve(), {
        once: true,
      })

      yield* signal.acquire(
        () => shift.books.journal,
        () => {
          shift.officeOpen = false
          shift.closed.push('office')
          if (incident) throw 'Safe will not lock'
        },
      )

      if (incident) {
        const firstToClose = ticketId(incident.releaseOrder[0])
        shift.connections.releaseGates.get(firstToClose)!.resolve()

        yield* signal.spawn(async (child) =>
          watchHarbour(shift, child, incident.stop),
        )
      }

      return yield* await signal.broadcast(
        () => readManifest(shift),
        {
          archive: async (rows) => archive(shift, rows),
          refunds: async (rows, branch) => refundDesk(shift, rows, branch),
        },
        { maxLag: 2 },
      )
    },
  )
}

type ShiftResult = Awaited<ReturnType<typeof runShift>>

// A claims clerk gets the serialized envelope, never a live exception.
type Notice =
  | { _tag: 'SailingRecalled'; sailing: typeof sailing }
  | { _tag: 'Timeout'; ms: 1 }

const claimsInspector = exitSchema<Notice, never, string, string>({
  error: {
    '~standard': {
      version: 1,
      vendor: 'harbour',
      validate(value: unknown) {
        if (typeof value === 'object' && value !== null && '_tag' in value) {
          if (
            value._tag === 'SailingRecalled' &&
            'sailing' in value &&
            value.sailing === sailing
          )
            return { value: { _tag: 'SailingRecalled', sailing } }
          if (value._tag === 'Timeout' && 'ms' in value && value.ms === 1)
            return { value: { _tag: 'Timeout', ms: 1 } }
        }
        return { issues: [{ message: 'Unrecognized incident' }] }
      },
    },
  },
  reason: {
    '~standard': {
      version: 1,
      vendor: 'harbour',
      validate(value: unknown) {
        return value === 'Purser went ashore'
          ? { value }
          : { issues: [{ message: 'Unrecognized departure' }] }
      },
    },
  },
  cause: {
    '~standard': {
      version: 1,
      vendor: 'underwriter',
      validate(value: unknown) {
        return typeof value === 'string'
          ? { value }
          : { issues: [{ message: 'Missing repair description' }] }
      },
    },
  },
})['~standard']

// At every change of shift, account for the crew and every open handle.
function checkShutdown(shift: Shift) {
  const { closed, connections, incident } = shift

  assert.equal(closed.at(-1), 'office')
  assert.equal(shift.activeWorkers, 0)
  assert.ok(shift.peakWorkers <= 3)
  assert.ok(shift.peakLag <= 3)
  assert.deepEqual(shift.quarantined, ['Syntax', 'UnknownTicket+BadFare'])

  const expectedClosures = [
    'office',
    'archive',
    'manifest',
    ...connections.opened,
    ...(incident ? ['radio', 'fax'] : []),
  ]

  assert.deepEqual(closed.toSorted(), expectedClosures.sort())
}

function checkInterruptedShift(shift: Shift, incident: Incident) {
  const { books, linesRead, connections } = shift
  const { opened, used, released } = connections

  // Two rejected lines, four passengers and at most two buffered rows.
  assert.ok(linesRead >= 6 && linesRead <= 8)
  assert.equal(shift.peakWorkers, 3)
  assert.equal(shift.passengersReady.size, 4)

  assert.equal(shift.bankCalls, 2)
  assert.equal(books.statement.length, 2)
  assert.deepEqual(
    books.bank,
    new Map([
      [ticketIds.filedReceipt, fareInCents(0)],
      [ticketIds.lostReceipt, fareInCents(1)],
    ]),
  )
  assert.deepEqual(
    books.journal,
    new Map([[ticketIds.filedReceipt, fareInCents(0)]]),
  )

  // The late connection must be closed without ever reaching a worker.
  assert.deepEqual(released, incident.releaseOrder.map(ticketId))
  assert.equal(opened.length, 5)
  assert.equal(new Set(opened).size, 5)
  assert.equal(used.length, 4)
  assert.equal(new Set(used).size, 4)
  assert.deepEqual(
    opened.filter((handle) => !used.includes(handle)),
    [`${ticketIds.lateConnection}#1`],
  )
}

async function checkIncidentReport(
  shift: Shift,
  incident: Incident,
  result: ShiftResult,
) {
  const primary = {
    recall: { _tag: 'SailingRecalled', sailing },
    disconnect: { _tag: 'Aborted', reason: 'Purser went ashore' },
    silence: { _tag: 'Timeout', ms: 1 },
  }[incident.stop]

  const defects: string[] = shift.manifestOrder
    .filter((seat) => ticketId(seat) !== ticketIds.lateConnection)
    .map((seat) =>
      ticketId(seat) === ticketIds.lostReceipt
        ? 'Receipt spool jammed'
        : 'Cash drawer stuck',
    )

  defects.push('Safe will not lock')

  const expectedFailure = left(suppressed(primary, defects.map(rejected)))
  assert.deepEqual(result, expectedFailure)

  if (selectedSchedule) {
    console.log('Transfer statement', shift.books.statement)
    console.log('Receipts on file', Object.fromEntries(shift.books.journal))
    console.log(
      'Manifest lines pulled',
      shift.linesRead,
      'of',
      shift.lines.length,
    )
    console.log('Connections released', shift.connections.released)
    console.dir(result.toJSON(), { depth: null })
  }

  const envelope = JSON.stringify(result)
  const report = await claimsInspector.validate(JSON.parse(envelope))

  assert.equal(report.issues, undefined)
  assert.deepEqual(report.value, expectedFailure)

  // The underwriter insists that “42” is not a repair description.
  const forgery = envelope.replace('"Safe will not lock"', '42')
  const verdict = await claimsInspector.validate(JSON.parse(forgery))
  assert.ok(verdict.issues)
}

function checkCompletedShift(shift: Shift, result: ShiftResult) {
  const { books, lines, linesRead, linesArchived, skippedReceipts } = shift
  const digest = createHash('sha256').update(Buffer.concat(lines)).digest('hex')

  assert.deepEqual(result, right({ archive: digest, refunds: passengerCount }))
  assert.equal(linesRead, lines.length)
  assert.equal(linesArchived, linesRead)

  assert.deepEqual(books.bank, expectedRefunds)
  assert.deepEqual(books.journal, expectedRefunds)
  assert.equal(books.statement.length, passengerCount)

  // A clean run retries one payment. A restart skips one filed receipt.
  assert.equal(
    shift.bankCalls,
    skippedReceipts ? passengerCount - 1 : passengerCount + 1,
  )
}

function checkDispute(shift: Shift, result: ShiftResult) {
  assert.deepEqual(
    result,
    left({
      _tag: 'DisputedFare',
      id: ticketIds.lostReceipt,
      paid: 1,
      due: fareInCents(1),
    }),
  )

  assert.equal(shift.bankCalls, 1)
  assert.equal(shift.books.journal.has(ticketIds.lostReceipt), false)
  assert.equal(shift.books.bank.get(ticketIds.lostReceipt), 1)
}

async function auditShift(shift: Shift) {
  const result = await runShift(shift)
  checkShutdown(shift)

  if (shift.incident) {
    checkInterruptedShift(shift, shift.incident)
    await checkIncidentReport(shift, shift.incident, result)
  } else if (shift.dispute) {
    checkDispute(shift, result)
  } else {
    checkCompletedShift(shift, result)
  }

  return shift.skippedReceipts
}

// Yesterday, again. Vary the queue and the order in which the bank
// hangs up independently. Every pair must lead to the same statement.
const seatOrders: SeatOrder[] = [
  [1, 2, 3],
  [1, 3, 2],
  [2, 1, 3],
  [2, 3, 1],
  [3, 1, 2],
  [3, 2, 1],
]

const stops = ['recall', 'disconnect', 'silence'] as const

function schedulesFor(stop: Stop) {
  return seatOrders.flatMap((manifestOrder) =>
    seatOrders.map((releaseOrder) => ({
      name: `${stop}/${manifestOrder.join('')}/${releaseOrder.join('')}`,
      manifestOrder,
      incident: { stop, releaseOrder },
    })),
  )
}

function sortedStatement(books: Books) {
  return books.statement.toSorted((a, b) => a.id.localeCompare(b.id))
}

async function replay(
  manifestOrder: SeatOrder,
  incident: Incident,
  reference: Ticket[],
) {
  const books = openBooks()
  const interrupted = startShift(books, manifestOrder, incident)
  assert.equal(await auditShift(interrupted), 0)

  // No workers, gates or pending promises may cross the shift boundary.
  const restored = structuredClone(books)
  const morning = startShift(restored, manifestOrder)

  assert.equal(await auditShift(morning), 1)
  assert.deepEqual(sortedStatement(restored), reference)
}

if (selectedSchedule) {
  assert.ok(
    stops.flatMap(schedulesFor).some(({ name }) => name === selectedSchedule),
    'Use stop/manifest/release, e.g. recall/312/123',
  )
}

// First, establish what an uneventful cancellation costs.
const normalOrder = seatOrders[0]!
const control = openBooks()
await auditShift(startShift(control, normalOrder))

const reference = sortedStatement(control)
const total = reference.reduce((sum, row) => sum + row.cents, 0)

assert.deepEqual(
  reference,
  Array.from(expectedRefunds, ([id, cents]) => ({ id, cents })),
)
assert.equal(total, 78_816)

for (const stop of stops) {
  let count = 0

  for (const { name, manifestOrder, incident } of schedulesFor(stop)) {
    if (selectedSchedule && selectedSchedule !== name) continue
    if (selectedSchedule) console.log(`Dispatch log for ${name}`)

    try {
      await replay(manifestOrder, incident, reference)
      count++
    } catch (cause) {
      console.error(`Replay with node examples/nightmare-vii.mts ${name}`)
      throw cause
    }
  }

  if (!selectedSchedule) {
    assert.equal(count, 36)
    console.log(
      `${stop}: ${count} incidents. Two paid, one receipt. Every replay reconciled.`,
    )
  }
}

// One final letter from the bank. They say the second passenger
// received one cent. Leave the books exactly as the claims clerk found them.
const dispute = structuredClone(control)
dispute.bank.set(ticketIds.lostReceipt, 1)
dispute.journal.delete(ticketIds.lostReceipt)
dispute.statement.find((ticket) => ticket.id === ticketIds.lostReceipt)!.cents =
  1

const before = structuredClone(dispute)
await auditShift(startShift(dispute, normalOrder, 'dispute'))
assert.deepEqual(dispute, before)

console.log('Disputed fare: 1 cent on file, 1,201 due. Referred to a human.')
console.log(
  `The Last Ferry to Yesterday. ${passengerCount} refunds, ${total.toLocaleString('en-US')} cents. Nobody got paid twice.`,
)
