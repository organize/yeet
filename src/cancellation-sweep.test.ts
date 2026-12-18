import { isDeepStrictEqual } from 'node:util'
import { expect, expectTypeOf, it } from 'vitest'

import {
  attempt,
  ensure,
  left,
  retry,
  rejected,
  scoped,
  suppressed,
  type Exit,
  type ScopeSignal,
  right,
  type Either,
  type InferE,
} from './index.ts'
import { explore } from './schedule.test-helper.ts'
import { checkSchedules, schedule, type Controls } from './testing.ts'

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
  const report = await checkSchedules(
    async (c) => run(c),
    (outcome, { decisions }) => {
      const cut = decisions.findIndex((d) => d.selected === 'abort#1')
      cuts.push(cut)
      const pending = steps[cut]
      if (
        !isDeepStrictEqual(
          decisions[cut]?.enabled,
          pending ? ['abort#1', pending] : ['abort#1'],
        ) ||
        !isDeepStrictEqual(
          decisions.slice(0, cut).map((d) => d.selected),
          steps.slice(0, cut),
        )
      )
        return left({ _tag: 'UnexpectedBoundary', cut })
      const events =
        cut <= steps.indexOf('close#1')
          ? ['open 1', 'close 1']
          : ['open 1', 'close 1', 'open 2', 'close 2']
      if (!isDeepStrictEqual(outcome.events, events))
        return left({ _tag: 'ResourceOrder', events })
      // The final success is committed once its scope starts closing.
      const expected =
        cut >= steps.indexOf('close#2')
          ? right('receipt')
          : left({ _tag: 'Aborted', reason })
      if (!isDeepStrictEqual(outcome.result, expected))
        return left({ _tag: 'WrongResult', expected })
      return outcome.balanced
    },
  )
  expect(report).toEqual(right({ runs: 7 }))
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

// Only the dependencies know where the controllable waits are. The task
// factory preserves each success literal and the error returned by release.
function readers({ gate, abort }: Controls, throwAudit = false) {
  const released: string[] = []
  function reader<const A, const E>(
    name: string,
    value: A,
    failure: E,
    throws = false,
  ) {
    return async function* (child: ScopeSignal) {
      const connection = yield* child.acquire(() => name, {
        async release(id) {
          await gate(`close ${id}`)
          released.push(id)
          if (throws) throw failure
          return left(failure)
        },
      })
      await gate(`read ${connection}`)
      return value
    }
  }
  const ledger = reader('ledger', 42, flush)
  const audit = reader('audit', 'ok', archive, throwAudit)
  const cancel = gate('abort').then(() => abort(reason))
  return { ledger, audit, reader, released, cancel }
}

const flush = { _tag: 'FlushFailed' } as const
const archive = { _tag: 'ArchiveFailed' } as const

function reconciliation(throwAudit: boolean) {
  return async (controls: Controls) => {
    const { ledger, audit, released, cancel } = readers(controls, throwAudit)
    const result = await scoped(controls.signal, async function* (owner) {
      return yield* await owner.forkAll([ledger, audit])
    })
    const atSettlement = [...released]
    await cancel
    return { result, atSettlement }
  }
}

it.each([false, true])(
  'keeps both concurrent release failures across cancellation (throw audit: %s)',
  async (throwAudit) => {
    const scenario = reconciliation(throwAudit)
    const report = await checkSchedules(
      scenario,
      async (outcome, { decisions }) => {
        const { result, atSettlement } = outcome
        expectTypeOf(result).toEqualTypeOf<
          Exit<
            never,
            [42, 'ok'],
            unknown,
            unknown,
            typeof flush | typeof archive
          >
        >()
        const order = decisions.map((d) => d.selected)
        const firstClose = order.findIndex((s) => s.startsWith('close '))
        const auditFirst = order[firstClose] === 'close audit#1'
        const releases = auditFirst ? ['audit', 'ledger'] : ['ledger', 'audit']
        if (!isDeepStrictEqual(atSettlement, releases))
          return left({ _tag: 'ReleaseOrder', releases })
        const first = auditFirst ? archive : flush
        const second = auditFirst ? flush : archive
        const cancel = order.indexOf('abort#1')
        // Late children report directly. Earlier cleanup arrives with the
        // interrupted join, after any direct reports.
        const failures = cancel < firstClose ? [first, second] : [second, first]
        const primary = auditFirst && throwAudit ? rejected(first) : first
        const expected =
          cancel === order.length - 1
            ? left(suppressed(primary, [rejected(second)]))
            : left(
                suppressed({ _tag: 'Aborted', reason }, failures.map(rejected)),
              )
        if (!isDeepStrictEqual(result, expected))
          return left({ _tag: 'WrongFailure', expected })
        const traced = await schedule(scenario, {
          replay: { decisions },
          trace: true,
        })
        if (traced._tag === 'Left') return traced
        return ensure(isDeepStrictEqual(traced.value.outcome, outcome), () => ({
          _tag: 'TraceChangedOutcome',
          traced: traced.value.outcome,
        }))
      },
    )
    expect(report).toEqual(right({ runs: 30 }))
  },
)

it('retains all three releases even when a losing sibling closed before cancellation', async () => {
  const indexFailure = { _tag: 'IndexFailed' } as const
  const scenario = async (controls: Controls) => {
    const { ledger, audit, reader, cancel } = readers(controls)
    const index = reader('index', true, indexFailure)
    const result = await scoped(controls.signal, async function* (owner) {
      return yield* await owner.forkAll([ledger, audit, index])
    })
    await cancel
    return result
  }

  const report = await checkSchedules(scenario, (outcome, { decisions }) => {
    if (outcome._tag !== 'Left' || outcome.error._tag !== 'Suppressed')
      return left({ _tag: 'MissingSuppression' })
    const { error, suppressed } = outcome.error
    const interrupted = decisions.at(-1)?.selected !== 'abort#1'
    if ((error._tag === 'Aborted') !== interrupted)
      return left({ _tag: 'WrongPrimary', error })
    const failures = suppressed.map((e) =>
      e._tag === 'Rejected' ? e.cause : e,
    )
    if (!interrupted) failures.push(error)
    return ensure(
      failures.length === 3 &&
        [flush, archive, indexFailure].every((f) => failures.includes(f)),
      () => ({ _tag: 'LostRelease', failures }),
    )
  })
  expect(report).toEqual(right({ runs: 630 }))
})
