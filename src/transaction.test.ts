import { expect, it } from 'vitest'

import {
  acquire,
  cleanupFailed,
  left,
  retry,
  right,
  scoped,
  suppressed,
} from './index.ts'
import { checkSchedules, type Controls } from './testing.ts'

function openLedger() {
  return { committed: false }
}

async function bookCabin({ choose, signal }: Controls) {
  const writes: string[] = []
  const jam = await choose.at('printer', { ready: false, jammed: true })
  const refused = await choose.at('bank', { paid: false, refused: true })

  const result = await scoped(signal, async function* (parent) {
    const ledger = yield* acquire(openLedger, (tx) => {
      if (!tx.committed) writes.push('rollback ledger')
    })
    const ticket = yield* scoped(parent, async function* () {
      yield* acquire(() => 'printer', {
        release: () => (jam ? left('Jam') : right(undefined)),
      })
      if (refused) return yield* left('Declined')
      return 'Booked'
    })
    writes.push('commit ledger')
    ledger.committed = true
    return ticket
  })
  return { result, writes, jam, refused }
}

it('can require a successful flush before commit with existing scopes', async () => {
  const report = await checkSchedules(
    bookCabin,
    ({ result, writes, jam, refused }) => {
      expect(writes).toEqual([
        jam || refused ? 'rollback ledger' : 'commit ledger',
      ])
      if (refused)
        expect(result).toEqual(
          left(jam ? suppressed('Declined', ['Jam']) : 'Declined'),
        )
      else
        expect(result).toEqual(
          jam ? left(cleanupFailed(['Jam'])) : right('Booked'),
        )
      return right(undefined)
    },
  )
  expect(report).toEqual(right({ runs: 4 }))
})

it('only retries a refused commit after a clean rollback', async () => {
  for (const stuck of [false, true]) {
    const events: string[] = []
    let busy = true
    const result = await retry(
      async function* () {
        const ledger = yield* acquire(openLedger, {
          release(tx) {
            if (tx.committed) return right(undefined)
            events.push('rollback')
            return stuck ? left({ _tag: 'Stuck' }) : right(undefined)
          },
        })
        events.push('commit')
        // The bank guarantees that Busy means no funds moved.
        if (busy) {
          busy = false
          return yield* left({ _tag: 'Busy' })
        }
        ledger.committed = true
        return 'Booked'
      },
      { attempts: 2, on: ['Busy'] },
    )
    if (stuck) {
      expect(result).toEqual(
        left(suppressed({ _tag: 'Busy' }, [{ _tag: 'Stuck' }])),
      )
      expect(events).toEqual(['commit', 'rollback'])
    } else {
      expect(result).toEqual(right('Booked'))
      expect(events).toEqual(['commit', 'rollback', 'commit'])
    }
  }
})
