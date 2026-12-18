import { expect, expectTypeOf, it } from 'vitest'

import {
  attempt,
  ensure,
  left,
  retry,
  right,
  type Either,
  type InferE,
} from './index.ts'
import {
  enumerate,
  explore,
  schedule,
  type Controls,
} from './schedule.test-helper.ts'

// The application knows about its dependencies, not gates or replay.
async function receipt(
  signal: AbortSignal,
  db: {
    open: () => Promise<number>
    read: (id: number) => Promise<Either<{ _tag: 'Busy' }, string>>
    close: (id: number) => Promise<void>
  },
) {
  return retry({ signal, attempts: 2, on: ['Busy'] }, async function* (child) {
    const id = yield* child.acquire(db.open, db.close)
    return yield* attempt(db.read(id))
  })
}

const reason = { _tag: 'Disconnected' }

async function run(
  { signal, gate, abort }: Controls,
  { busy = 1, cancel = true, broken = false } = {},
) {
  const opened: number[] = []
  const closed: number[] = []
  const events: string[] = []
  const db = {
    async open() {
      await gate('open')
      const id = opened.length + 1
      opened.push(id)
      events.push(`open ${id}`)
      return id
    },
    async read(id: number) {
      await gate('read')
      return id <= busy ? left({ _tag: 'Busy' }) : right('receipt')
    },
    async close(id: number) {
      await gate('close')
      // Mutant: a cancelled request is mistakenly allowed to skip cleanup.
      if (broken && signal.aborted) return
      closed.push(id)
      events.push(`close ${id}`)
    },
  }
  const cancellation = cancel
    ? gate('abort').then(() => abort(reason))
    : undefined
  const result = await receipt(signal, db)
  // Check at settlement, before waiting for a possible late cancellation.
  const balanced = ensure(
    opened.length === closed.length &&
      opened.every((id, i) => closed[i] === id),
    () => ({
      _tag: 'LeakedConnection',
      opened: [...opened],
      closed: [...closed],
    }),
  )
  await cancellation
  return { result, balanced, events }
}

it('cancels at every pending receipt dependency across a retry', async () => {
  const baseline = await schedule(async (c) => run(c, { cancel: false }))
  if (baseline._tag === 'Left') throw new Error(JSON.stringify(baseline.error))
  const steps = baseline.value.decisions.map((d) => d.selected)
  expect(steps).toEqual([
    'open#1',
    'read#1',
    'close#1',
    'open#2',
    'read#2',
    'close#2',
  ])
  expect(baseline.value.outcome.result).toEqual(right('receipt'))
  const early = await schedule(async (c) => {
    c.abort(reason)
    return run(c, { cancel: false })
  })
  expect(early).toMatchObject({
    _tag: 'Right',
    value: {
      decisions: [],
      outcome: { events: [], result: left({ _tag: 'Aborted', reason }) },
    },
  })

  const cuts: number[] = []
  for await (const { decisions, outcome } of enumerate(async (c) => run(c))) {
    const cut = decisions.findIndex((d) => d.selected === 'abort#1')
    cuts.push(cut)
    const pending = steps[cut]
    expect(decisions[cut]?.enabled).toEqual(
      pending ? ['abort#1', pending] : ['abort#1'],
    )
    expect(decisions.slice(0, cut).map((d) => d.selected)).toEqual(
      steps.slice(0, cut),
    )
    expect(outcome.balanced).toEqual(right(undefined))
    expect(outcome.events).toEqual(
      cut <= steps.indexOf('close#1')
        ? ['open 1', 'close 1']
        : ['open 1', 'close 1', 'open 2', 'close 2'],
    )
    // The final success is committed once its scope starts closing.
    expect(outcome.result).toEqual(
      cut >= steps.indexOf('close#2')
        ? right('receipt')
        : left({ _tag: 'Aborted', reason }),
    )
  }
  expect(cuts).toEqual(steps.map((_, i) => i).concat(steps.length))
})

it('shrinks a skipped close and replays the same decisions against the repair', async () => {
  let original: string[] | undefined
  const incident = await explore({
    seed: 41,
    runs: 1,
    generate: () => 1,
    smaller: (busy) => (busy ? [0] : []),
    async run(busy, c) {
      const outcome = await run(c, { busy, broken: true })
      original ??= outcome.events
      return outcome
    },
    check: (_, { balanced }) =>
      balanced._tag === 'Left' ? balanced.error._tag : undefined,
  })
  if (!incident) throw new Error('Expected the skipped close to leak')
  expect(original).toEqual(['open 1', 'close 1', 'open 2'])
  expect(incident.invariant).toBe('LeakedConnection')
  expect(incident.plan).toBe(0)
  expect(incident.decisions.map((d) => d.selected)).toEqual([
    'abort#1',
    'open#1',
    'close#1',
  ])
  for (const broken of [true, false]) {
    const replay = await schedule(
      async (c) => run(c, { busy: incident.plan, broken }),
      {
        replay: incident,
        trace: true,
      },
    )
    if (replay._tag === 'Left') throw new Error(JSON.stringify(replay.error))
    const { balanced, result } = replay.value.outcome
    expectTypeOf<
      Extract<InferE<typeof balanced>, { _tag: 'LeakedConnection' }>
    >().toEqualTypeOf<{
      readonly _tag: 'LeakedConnection'
      readonly opened: readonly number[]
      readonly closed: readonly number[]
    }>()
    expect(result).toEqual(left({ _tag: 'Aborted', reason }))
    expect(balanced).toEqual(
      broken
        ? left({ _tag: 'LeakedConnection', opened: [1], closed: [] })
        : right(undefined),
    )
    expect(replay.value.timeline).toContain('choose abort#1')
  }
})
