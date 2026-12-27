import assert from 'node:assert/strict'

import {
  acquire,
  cleanupFailed,
  left,
  resource,
  retry,
  right,
  scoped,
  spawn,
} from '../src/index.ts'
import {
  checkSchedules,
  compareSchedules,
  schedule,
  type Controls,
} from '../src/testing.ts'
import { untilAborted } from './until-aborted.mts'

type Guest = 'Ada' | 'Bea'
type System = 'ledger' | 'terminal'
type Policy = 'original' | 'stale offer' | 'changing key' | 'repaired'

const jam = { _tag: 'PrinterJam', room: 13 } as const

// The last room is available for one night. The ledger is a page in a
// book. The terminal enforces a unique room number in its own database.
function reservations(policy: Policy) {
  let system: System = 'ledger'
  const page: { guest?: Guest } = {}
  const terminal = new Map<number, Guest>()

  function midnight() {
    if (policy === 'original') return
    if (page.guest) terminal.set(13, page.guest)
    system = 'terminal'
  }

  function offer(guest: Guest) {
    const quotedBy = system
    return () => {
      // No await between checking the active book and claiming its room.
      const destination = policy === 'stale offer' ? quotedBy : system
      if (destination === 'ledger') {
        if (page.guest) return false
        page.guest = guest
      } else {
        if (terminal.has(13)) return false
        terminal.set(13, guest)
      }
      return true
    }
  }

  function paymentKey(guest: Guest) {
    const stay = `13/${guest}`
    return policy === 'changing key' ? `${system}/${stay}` : stay
  }

  function occupant() {
    return system === 'terminal' ? terminal.get(13) : page.guest
  }

  return { midnight, offer, paymentKey, occupant }
}

function hotel(policy: Policy) {
  return async ({ signal, choose, gate }: Controls) => {
    // Set the night's weather once. A second booking must be observable
    // even if the reference hotel never made a second call to the bank.
    const loseReply = await choose.at('bank', { ready: false, lost: true })
    const jammed = await choose.at('printer', { ready: false, jammed: true })
    const desk = reservations(policy)
    const bookings: Guest[] = []
    const charges: Guest[] = []
    const keys: Guest[] = []
    const releases: string[] = []
    const accepted = new Set<string>()

    const printer = resource(async function* () {
      const print = yield* acquire(
        () => (guest: Guest) => {
          keys.push(guest)
        },
        {
          release() {
            releases.push('printer')
            return jammed ? left(jam) : right(undefined)
          },
        },
      )
      yield* spawn(async (child) => {
        await untilAborted(child)
        releases.push('monitor')
        return right(undefined)
      })
      return print
    })

    const result = await scoped(signal, async function* (owner) {
      // Reception owns the printer across both shifts and every retry.
      const print = yield* printer

      function clerk(guest: Guest) {
        return async (child: AbortSignal) => {
          await gate(`offer ${guest}`)
          const claim = desk.offer(guest)
          await gate(`book ${guest}`)
          if (!claim()) {
            await gate(`reply ${guest}`)
            return right('Full')
          }
          bookings.push(guest)

          let attempt = 0
          return retry(
            { signal: child, attempts: 2, on: ['LostReply'] },
            async function* () {
              const key = yield* acquire(
                () => desk.paymentKey(guest),
                () => {
                  releases.push(`bank ${guest}`)
                },
              )
              if (!accepted.has(key)) {
                accepted.add(key)
                charges.push(guest)
              }

              if (++attempt === 1) {
                await gate(`reply ${guest}`)
                if (loseReply) return yield* left({ _tag: 'LostReply' })
              }
              print(guest)
              return 'Booked'
            },
          )
        }
      }

      return yield* owner.forkAll({
        Ada: clerk('Ada'),
        Bea: clerk('Bea'),
        clock: async () => {
          await gate('midnight')
          desk.midnight()
          return right(undefined)
        },
      })
    })
    return {
      bookings,
      charges,
      keys,
      releases,
      occupant: desk.occupant(),
      result,
      loseReply,
      jammed,
    }
  }
}

const reference = hotel('original')
const repaired = hotel('repaired')

for (const policy of ['stale offer', 'changing key'] as const) {
  const candidate = hotel(policy)
  const report = await compareSchedules(reference, candidate, {
    shrink: true,
    maxContrasts: 32,
  })
  assert.ok(report._tag === 'Left' && report.error._tag === 'Violation')
  const { replay, error, contrast } = report.error
  assert.ok('actual' in error)
  assert.equal(
    error._tag,
    policy === 'stale offer' ? 'Changed:bookings' : 'Changed:charges',
  )
  assert.equal(error.index, 1)
  const { bookings, charges } = error.actual
  assert.equal(bookings.length, policy === 'stale offer' ? 2 : 1)
  assert.equal(charges.length, 2)
  assert.equal(new Set(charges).size, bookings.length)
  assert.ok(contrast?.passing)
  const neighbor = await schedule(candidate, {
    replay: contrast.passing.replay,
  })
  assert.ok(neighbor._tag === 'Right')
  assert.deepEqual(neighbor.value.outcome, contrast.passing.outcome)
  const again = await schedule(candidate, { replay })
  assert.ok(again._tag === 'Right')
  assert.deepEqual(again.value.outcome, error.actual)
  console.log(
    policy,
    error._tag,
    replay.decisions.map((d) => d.selected).join(' → '),
  )
  console.log('  bookings', bookings, 'debits', charges)
  const fork = contrast.passing.index
  console.log(
    '  passes with',
    contrast.passing.replay.decisions[fork]?.selected,
    'instead of',
    replay.decisions[fork]?.selected,
  )
}

// Two ordered triples and one bell have 7! / (3! × 3!) interleavings.
// Four combinations of bank and printer faults bring the total to 560.
const nights = 560
const audit = await checkSchedules(reference, (night, replay) => {
  const { bookings, charges, keys, releases, result, loseReply, jammed } = night
  const order = replay.decisions.map((d) => d.selected)
  const guest =
    order.indexOf('book Ada#1') < order.indexOf('book Bea#1') ? 'Ada' : 'Bea'
  assert.deepEqual(bookings, [guest])
  assert.equal(night.occupant, guest)
  assert.deepEqual(charges, [guest])
  assert.deepEqual(keys, [guest])
  const session = `bank ${guest}`
  assert.deepEqual(releases, [
    session,
    ...(loseReply ? [session] : []),
    'monitor',
    'printer',
  ])
  assert.deepEqual(
    result,
    jammed
      ? left(cleanupFailed([jam]))
      : right({
          Ada: bookings[0] === 'Ada' ? 'Booked' : 'Full',
          Bea: bookings[0] === 'Bea' ? 'Booked' : 'Full',
          clock: undefined,
        }),
  )
  return right(undefined)
})
assert.deepEqual(audit, right({ runs: nights }))
assert.deepEqual(
  await compareSchedules(reference, repaired),
  right({ runs: nights }),
)
console.log(
  `${nights} nights. One room, one debit, one key. The printer has filed a grievance.`,
)
