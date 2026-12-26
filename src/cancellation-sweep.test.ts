import { isDeepStrictEqual } from 'node:util'
import { expect, expectTypeOf, it } from 'vitest'

import { cleanupFailed } from './async.ts'
import { compare } from './differential.test-helper.ts'
import {
  acquire,
  attempt,
  ensure,
  left,
  retry,
  rejected,
  scoped,
  suppressed,
  type Exit,
  right,
  type Either,
  type InferE,
} from './index.ts'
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
  return retry({ signal, attempts: 2, on: ['Busy'] }, async function* () {
    const id = yield* acquire(db.open, db.close)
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
  const report = await checkSchedules(
    async (c, busy) => run(c, { busy, broken: true }),
    ({ balanced }) => balanced,
    {
      seed: 41,
      maxRuns: 1,
      shrink: true,
      generate: () => 1,
      smaller: (busy) => (busy ? [0] : []),
    },
  )
  if (report._tag !== 'Left' || report.error._tag !== 'Violation')
    throw new Error('Expected the skipped close to leak')
  const incident = report.error
  expect(incident.original?.outcome.events).toEqual([
    'open 1',
    'close 1',
    'open 2',
  ])
  expect(incident.error._tag).toBe('LeakedConnection')
  expect(incident.input).toBe(0)
  expect(incident.replay.decisions.map((d) => d.selected)).toEqual([
    'abort#1',
    'open#1',
    'close#1',
  ])
  for (const broken of [true, false]) {
    const replay = await schedule(
      async (c) => run(c, { busy: incident.input, broken }),
      {
        replay: incident.replay,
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
    return async function* () {
      const connection = yield* acquire(() => name, {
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
      return yield* owner.forkAll([ledger, audit])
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
        // One group reports its winner before the losing release. An
        // intervening parent abort must not reverse those two failures.
        const primary = auditFirst && throwAudit ? rejected(first) : first
        const expected =
          cancel === order.length - 1
            ? left(cleanupFailed([primary, rejected(second)]))
            : left(
                suppressed({ _tag: 'Aborted', reason }, [
                  rejected(first),
                  rejected(second),
                ]),
              )
        if (!isDeepStrictEqual(result, expected))
          return left({ _tag: 'WrongFailure', expected })
        return compare(outcome, { decisions }, scenario, true)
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
      return yield* owner.forkAll([ledger, audit, index])
    })
    await cancel
    return result
  }

  const report = await checkSchedules(scenario, (outcome, { decisions }) => {
    if (outcome._tag !== 'Left') return left({ _tag: 'MissingFailure' })
    const interrupted = decisions.at(-1)?.selected !== 'abort#1'
    const report = outcome.error
    const list =
      report._tag === 'Suppressed' &&
      report.error._tag === 'Aborted' &&
      interrupted
        ? report.suppressed
        : report._tag === 'CleanupFailed' && !interrupted
          ? report.failures
          : undefined
    if (!list) return left({ _tag: 'WrongPrimary', report })
    const failures = list.map(({ cause }) =>
      cause._tag === 'Rejected' ? cause.cause : cause,
    )
    return ensure(
      failures.length === 3 &&
        [flush, archive, indexFailure].every((f) => failures.includes(f)),
      () => ({ _tag: 'LostRelease', failures }),
    )
  })
  expect(report).toEqual(right({ runs: 630 }))
})

it('shrinks a missing close without consulting the resource balance invariant', async () => {
  async function observe(c: Controls, busy: number, broken = false) {
    const { result, events } = await run(c, { busy, broken })
    return { result, events }
  }
  const report = await checkSchedules(
    observe,
    (outcome, replay, busy) =>
      compare(outcome, replay, (c) => observe(c, busy, true)),
    {
      seed: 41,
      maxRuns: 1,
      shrink: true,
      generate: () => 1,
      smaller: (busy) => (busy ? [0] : []),
    },
  )
  if (report._tag !== 'Left' || report.error._tag !== 'Violation')
    throw new Error('Expected the missing close')
  const { original, input, error, outcome, replay } = report.error
  expect(original?.error).toMatchObject({ _tag: 'Changed:events', index: 3 })
  expect(input).toBe(0)
  expect(replay.decisions.map((d) => d.selected)).toEqual([
    'abort#1',
    'open#1',
    'close#1',
  ])
  expect(outcome.events).toEqual(['open 1', 'close 1'])
  if (error._tag !== 'Changed:events') throw new Error(JSON.stringify(error))
  expectTypeOf(error.actual.result).toEqualTypeOf<typeof outcome.result>()
  expect(error.index).toBe(1)
  expect(error.actual).toEqual({ result: outcome.result, events: ['open 1'] })
})
