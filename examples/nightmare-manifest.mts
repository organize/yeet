import assert from 'node:assert/strict'

import {
  acquire,
  cleanupFailed,
  either,
  ensure,
  left,
  recover,
  retry,
  right,
  scoped,
  suppressed,
} from '../src/index.ts'
import {
  checkSchedules,
  compareSchedules,
  formatFailure,
  schedule,
  type Controls,
} from '../src/testing.ts'

const fare = { id: 'Cabin 9', cents: 700 }
const jam = { _tag: 'PrinterJam', tray: 'refunds' } as const
type Policy = 'ledger' | 'receipt' | 'reconcile'

function issueCredit(writes: number[], ticket: typeof fare) {
  const prior = writes[1]
  if (prior !== undefined) return left({ _tag: 'AlreadyPaid', cents: -prior })
  writes.push(-ticket.cents)
  return right(ticket)
}

function refund(writes: number[], ticket: typeof fare) {
  return recover(issueCredit(writes, ticket), {
    AlreadyPaid: (prior) =>
      either(function* () {
        yield* ensure(prior.cents === ticket.cents, () => ({
          _tag: 'DisputedFare',
          paid: prior.cents,
          due: ticket.cents,
        }))
        return ticket
      }),
  })
}

function sailing(policy: Policy) {
  return async ({ choose, gate, signal, abort }: Controls) => {
    const lost = await choose.at('bank', { delivered: false, lost: true })
    const missingCredit = await choose.at('credit', {
      delivered: false,
      lost: true,
    })
    const jammed = await choose.at('printer', { ready: false, jammed: true })
    const writes: number[] = []
    const releases: string[] = []
    const manifest: string[] = []
    let closed = false
    let received = false

    async function passenger() {
      // The bank has already accepted the fare. Its reply is still at sea.
      writes.push(fare.cents)
      return scoped(signal, async () => {
        await gate('reply')
        received = !lost
        await gate('board')
        if (signal.aborted) return left({ _tag: 'PassengerGone' })
        if (closed) return left({ _tag: 'ManifestClosed' })
        if (!received) return left({ _tag: 'MissingReceipt' })
        manifest.push(fare.id)
        return right('Aboard')
      })
    }

    async function captain() {
      await gate('close')
      closed = true
    }

    async function cancellation() {
      await gate('cancel')
      abort('Passenger went home')
    }

    const [pass] = await Promise.all([passenger(), captain(), cancellation()])

    // Compensation belongs to the purser. A departed passenger cannot
    // cancel it, and the printer must close even if the credit reply is lost.
    const paid = policy === 'receipt' ? received : writes.length > 0

    async function settle() {
      if (pass._tag === 'Right' || !paid) return right('Nothing due')

      let attempts = 0
      return retry(
        async function* () {
          const attempt = ++attempts
          yield* acquire(() => 'printer', {
            release(name) {
              releases.push(name)
              return jammed ? left(jam) : right(undefined)
            },
          })

          // The model knows which write landed. The real clerk has to ask.
          if (policy === 'reconcile') yield* refund(writes, fare)
          else if (attempt === 1) writes.push(-fare.cents)

          if (missingCredit && attempt === 1)
            return yield* left({ _tag: 'LostReply' })
          return 'Credited'
        },
        { attempts: 2, on: ['LostReply'] },
      )
    }

    const settlement = await settle()

    return {
      pass,
      manifest,
      writes,
      releases,
      settlement,
      lost,
      missingCredit,
      jammed,
    }
  }
}

const reference = sailing('ledger')
const broken = sailing('receipt')
const repaired = sailing('reconcile')
const report = await compareSchedules(reference, broken, { shrink: true })
assert.ok(report._tag === 'Left' && report.error._tag === 'Violation')
const { error, replay, outcome } = report.error
assert.ok('actual' in error)
assert.equal(error._tag, 'Changed:writes')
assert.deepEqual(error.actual.pass, outcome.pass)
assert.deepEqual(error.actual.writes, [700])
assert.deepEqual(outcome.writes, [700, -700])
const again = await schedule(broken, { replay })
assert.ok(again._tag === 'Right')
assert.deepEqual(again.value.outcome, error.actual)
console.log(formatFailure(report.error))

// The reply precedes boarding. Closing and cancellation can land anywhere.
const runs = 12 * 2 * 2 * 2
const audit = await checkSchedules(repaired, (trip, path) => {
  const order = path.decisions.map((d) => d.selected)
  const boarded = order.indexOf('board#1')
  const cancelled = order.indexOf('cancel#1') < boarded
  const closed = order.indexOf('close#1') < boarded
  const aboard = !cancelled && !closed && !trip.lost
  assert.deepEqual(trip.manifest, aboard ? [fare.id] : [])
  assert.deepEqual(trip.writes, aboard ? [700] : [700, -700])
  assert.deepEqual(
    trip.releases,
    aboard
      ? []
      : trip.missingCredit && !trip.jammed
        ? ['printer', 'printer']
        : ['printer'],
  )
  if (aboard) assert.deepEqual(trip.pass, right('Aboard'))
  else {
    assert.equal(trip.pass._tag, 'Left')
    assert.equal(
      trip.pass.error._tag,
      cancelled ? 'Aborted' : closed ? 'ManifestClosed' : 'MissingReceipt',
    )
  }
  if (aboard) assert.deepEqual(trip.settlement, right('Nothing due'))
  else if (!trip.jammed) assert.deepEqual(trip.settlement, right('Credited'))
  else if (!trip.missingCredit)
    assert.deepEqual(trip.settlement, left(cleanupFailed([jam])))
  else
    assert.deepEqual(
      trip.settlement,
      left(suppressed({ _tag: 'LostReply' }, [jam])),
    )
  return right(undefined)
})
assert.deepEqual(audit, right({ runs }))
assert.deepEqual(await compareSchedules(reference, repaired), right({ runs }))
console.log(`${runs} sailings. Everyone got a crossing or their money back.`)
