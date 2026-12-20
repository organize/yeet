import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'

import { createTrace, formatTrace, named, explain } from '../src/diagnostics.ts'
import { deadline, left, retry, right, type ScopeSignal } from '../src/index.ts'

// The Office of Premature Congratulations
//
// Three vans. Thirty-six congratulatory telegrams. One election.
// The mayor has asked that we get a head start on the paperwork.

const routes = ['Harbour', 'Hill', 'Heath'] as const
type Route = (typeof routes)[number]
const addresses = Array.from({ length: 12 }, (_, i) => i + 1)

async function shift(recount: Route | undefined, traced: boolean) {
  const trace = traced ? createTrace() : undefined
  const loaded = Promise.withResolvers<void>()
  const unloading = Promise.withResolvers<void>()
  const unjam = Promise.withResolvers<void>()
  const parked = new Set<Route>()
  const delivered = new Set<string>()
  const recovered = new Set<string>()
  const attempts = new Map<string, number>()
  const returned: Route[] = []

  async function* print(address: string, worker: ScopeSignal) {
    return yield* retry(
      { signal: worker, attempts: 2, on: ['OutOfRibbon'] },
      async function* () {
        const count = attempts.getOrInsert(address, 0) + 1
        attempts.set(address, count)
        if (count === 1 && address.endsWith('/7'))
          return yield* left({ _tag: 'OutOfRibbon' })
        return address
      },
    )
  }

  // Whichever van is next in the rota has the unreliable rear door.
  const stuck =
    routes[(routes.indexOf(recount ?? 'Harbour') + 1) % routes.length]!

  function dispatch(route: Route) {
    return async function* (crew: ScopeSignal) {
      const sack = yield* crew.acquire(
        named(`${route} sack`, () => right(new Set<string>())),
        async (letters) => {
          returned.push(route)
          if (returned.length === routes.length) unloading.resolve()
          if (recount && route === stuck) {
            await unjam.promise
          }
          for (const letter of letters) recovered.add(letter)
          if (recount && route === stuck) return Promise.reject('Bent crowbar')
        },
      )

      for await (const { result } of crew.forkEach(
        addresses,
        { concurrency: 3 },
        async function* (number, worker) {
          return yield* print(`${route}/${number}`, worker)
        },
      )) {
        sack.add(yield* result)
        if (sack.size % 4 === 0) await setImmediate()
      }

      parked.add(route)
      if (parked.size === routes.length) loaded.resolve()
      await loaded.promise

      if (route === recount) return yield* left({ _tag: 'Recount', route })
      if (recount) {
        if (!crew.aborted)
          await new Promise<void>((resolve) =>
            crew.addEventListener('abort', () => resolve(), { once: true }),
          )
        return 0
      }

      for (const letter of sack) delivered.add(letter)
      const count = sack.size
      sack.clear()
      return count
    }
  }

  const job = deadline(
    { ms: 5000, ...(trace && { signal: trace.signal }) },
    async function* (office) {
      return yield* office.forkAll({
        Harbour: dispatch('Harbour'),
        Hill: dispatch('Hill'),
        Heath: dispatch('Heath'),
      })
    },
  )

  if (recount) {
    // Let an early exit fail the assertion instead of hanging the replay.
    await Promise.race([unloading.promise, job])
    assert.equal(returned.length, routes.length)
    assert.equal(recovered.size, 2 * addresses.length)
    const live = trace?.snapshot()
    if (live) {
      const jam = live.pending.find((event) => event.kind === 'release')
      assert.ok(jam)
      const van = live.events.find((event) => event.id === jam.parent)
      assert.equal(van?.index, routes.indexOf(stuck))
      assert.equal(van.label, stuck)
      const winner = live.events.find(
        (event) =>
          event.kind === 'forkAll' &&
          event.phase === 'failure' &&
          event.tag === 'Recount',
      )
      assert.ok(winner)
      assert.equal(
        live.events.filter(
          (event) => event.phase === 'cancel' && event.cause === winner.id,
        ).length,
        2,
      )
      if (process.argv[2] === recount) {
        const events = live.events.filter(
          (e) => e.kind === 'forkAll' || e.kind === 'release',
        )
        console.log(formatTrace({ ...live, events }))
      }
    }
    unjam.resolve()
  }

  const outcome = await job
  assert.deepEqual(returned.sort(), [...routes].sort())
  assert.equal(attempts.size, 36)
  assert.equal([...attempts.values()].filter((count) => count === 2).length, 3)
  assert.equal(delivered.size, recount ? 0 : 36)
  assert.equal(recovered.size, recount ? 36 : 0)
  if (trace) {
    const snapshot = trace.snapshot()
    assert.equal(snapshot.pending.length, 0)
    const report = explain(snapshot)
    const office = report.roots[0]!
    assert.equal(office.origin?.label, recount)
    assert.equal(office.cancellations.length, recount ? 2 : 0)
    assert.equal(office.releases.length, routes.length)
    assert.deepEqual(
      office.failedReleases.map((event) => event.label),
      recount ? [`${stuck} sack`] : [],
    )
    if (recount && process.argv[2] === recount) console.log(report.summary)
  }
  if (recount) {
    assert.equal(outcome._tag, 'Left')
    assert.deepEqual(outcome.error, {
      _tag: 'Suppressed',
      error: { _tag: 'Recount', route: recount },
      suppressed: [{ _tag: 'Rejected', cause: 'Bent crowbar' }],
    })
  } else assert.deepEqual(outcome, right({ Harbour: 12, Hill: 12, Heath: 12 }))

  return { outcome, delivered, recovered, attempts }
}

if (process.argv[2])
  assert.ok(
    routes.some((route) => route === process.argv[2]),
    'Choose Harbour, Hill or Heath',
  )
for (const recount of [undefined, ...routes]) {
  const ordinary = await shift(recount, false)
  assert.deepEqual(await shift(recount, true), ordinary)
  console.log(
    recount
      ? `${recount} recount · 24 returned, 12 behind the jammed door · ${ordinary.recovered.size} recovered`
      : `All clear · ${ordinary.delivered.size} delivered`,
  )
}
