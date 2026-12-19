import { expect, expectTypeOf, it } from 'vitest'

import {
  aborted,
  left,
  rejected,
  suppressed,
  type Rejected,
  resource,
  right,
  scoped,
  siblingSettled,
  type Resource,
  type ScopeSignal,
} from './index.ts'
import { transfer } from './scope-cleanup.ts'
import { Scope } from './scope.ts'
import { checkSchedules } from './testing.ts'

function cleanupFailure([first, ...others]: Rejected[]) {
  if (first) return left(others.length ? suppressed(first, others) : first)
  return undefined
}

// Private experiment. Keep the winning scope intact, including its shared
// graph and disposal order. Each speculative branch has its own cache.
function first<E, A, R>(candidates: readonly Resource<E, A, R>[]) {
  async function race(parent: ScopeSignal) {
    const owners = candidates.map(() => new Scope(parent))
    let winner: { owner: Scope; value: Awaited<A> } | undefined
    const errors = await Promise.all(
      owners.map(async (owner, i) => {
        try {
          const step = await owner.signal.acquire(candidates[i]!).next()
          if (!step.done) owner.fail(step.value)
          else if (!winner && !parent.aborted && !owner.signal.aborted) {
            winner = { owner, value: step.value }
            for (const other of owners)
              if (other !== owner)
                other.fail(left(aborted(siblingSettled())), siblingSettled())
            return
          }
        } catch (cause) {
          // A bad factory must not reject the whole join and orphan a winner.
          owner.fail(left(rejected(cause)))
        }
        return (await owner.close())?.error as unknown
      }),
    )
    const cleanup = owners.flatMap((owner) =>
      owner.currentCleanupFailures().map(transfer),
    )
    return { winner, errors, cleanup }
  }

  const lease = resource(race, {
    async release({ winner, cleanup }) {
      if (winner) {
        await winner.owner.close()
        cleanup.push(...winner.owner.currentCleanupFailures().map(transfer))
      }
      // Cancellation can prevent the builder below from ever resuming.
      return cleanupFailure(cleanup) ?? right(undefined)
    },
  })
  return resource(function* () {
    const { winner, errors, cleanup } = yield* lease
    // Deliver loser failures exactly once, either here or at disposal.
    const failure = cleanupFailure(cleanup.splice(0))
    if (!winner) return left({ _tag: 'AllFailed', errors })
    if (failure) return failure
    return right(winner.value)
  })
}

it('keeps only the winning dependency graph alive until its last user closes', async () => {
  const report = await checkSchedules(
    async ({ signal, gate }) => {
      const live = new Set<string>()
      const events: string[] = []
      function replica(name: string) {
        const db = resource(
          async () => {
            await gate(name)
            live.add(name)
            return name
          },
          (id) => {
            expect(live.delete(id)).toBe(true)
            events.push(`close ${id}`)
          },
        ).shared()
        return resource(function* () {
          const { a, b } = yield* resource({ a: db, b: db })
          expect(a).toBe(b)
          return a
        })
      }
      const result = await scoped(signal, async function* (s) {
        const id = yield* s.acquire(first([replica('east'), replica('west')]))
        expectTypeOf(id).toEqualTypeOf<string>()
        expect([...live]).toEqual([id])
        yield* s.acquire(
          () => id,
          (name) => {
            events.push(`release user ${name}`)
          },
        )
        return id
      })
      expect(live.size).toBe(0)
      if (result._tag === 'Left') throw new Error(JSON.stringify(result))
      const id = result.value
      expect(events).toEqual([
        `close ${id === 'east' ? 'west' : 'east'}`,
        `release user ${id}`,
        `close ${id}`,
      ])
    },
    () => right(undefined),
  )
  expect(report).toEqual(right({ runs: 2 }))
})

it('preserves ordered failures after partial acquisition', async () => {
  const closed: string[] = []
  function offline(name: string) {
    return resource(function* () {
      yield* resource(
        () => name,
        (id) => {
          closed.push(id)
        },
      )
      return yield* left(name)
    })
  }
  const result = await scoped(async function* (s) {
    return yield* s.acquire(first([offline('a'), offline('b')]))
  })
  expect(result).toEqual(left({ _tag: 'AllFailed', errors: ['a', 'b'] }))
  expect(closed.sort()).toEqual(['a', 'b'])
})

it('joins late opens and keeps both release failures across cancellation', async () => {
  const report = await checkSchedules(
    async ({ signal, gate, abort }) => {
      const closed: string[] = []
      const cancel = gate('cancel').then(() => abort('stop'))
      function replica(name: string) {
        return resource(
          async () => {
            await gate(`open ${name}`)
            return name
          },
          {
            release: async (id) => {
              await gate(`close ${id}`)
              closed.push(id)
              return left(id)
            },
          },
        )
      }
      const result = await scoped(signal, async function* (s) {
        yield* s.acquire(first([replica('east'), replica('west')]))
        throw new Error('must not expose a handle after failed loser cleanup')
      })
      await cancel
      return { result, closed }
    },
    ({ result, closed }, { decisions }) => {
      expect(closed.toSorted()).toEqual(['east', 'west'])
      const path = decisions.map((d) => d.selected)
      const cancel = path.indexOf('cancel#1')
      const firstClose = path.findIndex((d) => d.startsWith('close '))
      // With no winner both losers are joined in input order. Otherwise
      // the loser's cleanup precedes disposal of the retained winner.
      const [a, b] = cancel === 0 ? ['east', 'west'] : closed
      const failures = suppressed(rejected(a), [rejected(b)])
      expect(result).toEqual(
        left(
          cancel < firstClose
            ? suppressed(aborted('stop'), [failures])
            : failures,
        ),
      )
      return right(undefined)
    },
  )
  expect(report).toEqual(right({ runs: 14 }))
})

it('retains failed cleanup from an earlier rejected candidate and closes the winner', async () => {
  const events: string[] = []
  const east = resource(function* () {
    yield* resource(() => 'east', {
      release: (id) => {
        events.push(id)
        return left('flush')
      },
    })
    return yield* left('offline')
  })
  const run = await checkSchedules(
    async ({ signal, gate }) => {
      const west = resource(
        async () => {
          await gate('west')
          return 'west'
        },
        (id) => {
          events.push(id)
        },
      )
      return scoped(signal, async function* (s) {
        return yield* s.acquire(first([east, west]))
      })
    },
    (result) => {
      expect(result).toEqual(left(rejected('flush')))
      return right(undefined)
    },
  )
  expect(run).toEqual(right({ runs: 1 }))
  expect(events).toEqual(['east', 'west'])
})
