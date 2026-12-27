import assert from 'node:assert/strict'

import {
  acquire,
  spawn,
  deadline,
  left,
  resource,
  retry,
  right,
} from '../src/index.ts'
import { checkSchedules, schedule, type Controls } from '../src/testing.ts'

const pressTime = Temporal.Duration.from({ milliseconds: 7 })
const leaseChange = Temporal.Duration.from({ milliseconds: 1 })
const shortLease = Temporal.Duration.from({ milliseconds: 2 })
const fullLease = Temporal.Duration.from({ milliseconds: 100 })

// Two presses can grant local leases. Only the wire service can see
// whether it has already published the evening edition.
function evening(key: 'lease' | 'edition') {
  return async ({ signal, choose, sleep, now }: Controls, delay: number) => {
    // Keep the shrinker's input JSON-friendly across saved replays.
    const receiptDelay = Temporal.Duration.from({ milliseconds: delay })
    const incident = await choose(
      'normal',
      'lost receipt',
      'expiry',
      'jam',
      'both',
    )
    const sent = new Set<string>()
    const live = new Set<string>()
    const events: string[] = []
    const log = (event: string) => events.push(`${now()}ms ${event}`)
    let attempts = 0

    function press(name: string) {
      return resource(async function* () {
        const lease = `${name}-${attempts}`
        yield* spawn(async (child) => {
          await sleep(
            incident === 'expiry' || incident === 'both'
              ? shortLease
              : fullLease,
            child,
          )
          if (child.aborted) return right(undefined)
          log(`expire ${lease}`)
          return left({ _tag: 'Expired', lease })
        })
        return yield* acquire(
          async () => {
            live.add(lease)
            log(`open ${lease}`)
            await sleep(leaseChange)
            return lease
          },
          {
            release: async (lease) => {
              await sleep(leaseChange)
              assert.ok(live.delete(lease))
              log(`close ${lease}`)
              if (live.size && (incident === 'jam' || incident === 'both'))
                return left({ _tag: 'Jammed', lease })
              return right(undefined)
            },
          },
        )
      })
    }

    const lease = resource.first([press('east'), press('west')])
    const result = await deadline(
      { signal, ms: pressTime },
      async function* (job) {
        return yield* retry(
          { signal: job, attempts: 2, on: ['NoReceipt'] },
          async function* (attempt) {
            assert.equal(live.size, 0)
            attempts++
            const id = yield* lease
            assert.deepEqual([...live], [id])
            const token = key === 'lease' ? id : 'evening'
            log((sent.has(token) ? 'duplicate ignored ' : 'publish ') + id)
            sent.add(token)
            await sleep(receiptDelay, attempt)
            attempt.throwIfAborted()
            if (incident === 'lost receipt' && attempts === 1)
              return yield* left({ _tag: 'NoReceipt' })
            return id
          },
        )
      },
    )
    assert.equal(live.size, 0)
    return { incident, events, copies: sent.size, attempts, result }
  }
}

function once({ copies }: { copies: number }) {
  return copies > 1 ? left({ _tag: 'ExtraEdition' }) : right(undefined)
}

const unsafe = evening('lease')
const report = await checkSchedules(unsafe, once, {
  seed: 13,
  generate: () => 1,
  smaller: (n) => (n ? [0] : []),
  shrink: true,
  maxRuns: 500,
})
assert.equal(report._tag, 'Left')
assert.equal(report.error._tag, 'Violation')
const saved = report.error
assert.equal(saved.input, 0)
assert.equal(saved.original?.input, 1)
const fixed = evening('edition')
for (const scenario of [unsafe, fixed]) {
  const replay = await schedule(scenario, { replay: saved, trace: true })
  assert.equal(replay._tag, 'Right')
  const { outcome, snapshot, timeline } = replay.value
  assert.deepEqual(snapshot?.pending, [])
  assert.equal(outcome.copies, scenario === unsafe ? 2 : 1)
  if (scenario === unsafe) assert.deepEqual(outcome, saved.outcome)
  console.log(outcome.events.join(' → '))
  if (process.argv[2] === 'trace') console.log(timeline)
}

const interrupted = async (controls: Controls) => fixed(controls, 1)
const seen = new Set<string>()
const checked = await checkSchedules(
  interrupted,
  async (outcome, replay) => {
    const run = await schedule(interrupted, { replay, trace: true })
    assert.equal(run._tag, 'Right')
    assert.deepEqual(run.value.outcome, outcome)
    assert.deepEqual(run.value.snapshot?.pending, [])

    const { incident, result, copies, attempts } = outcome
    const tag = result._tag === 'Left' ? result.error._tag : 'Right'
    seen.add(`${incident}/${tag}`)
    assert.equal(attempts, incident === 'lost receipt' ? 2 : 1)
    if (incident === 'normal' || incident === 'lost receipt') {
      assert.equal(copies, 1)
      assert.equal(tag, incident === 'normal' ? 'Right' : 'Timeout')
    } else if (incident === 'expiry') {
      assert.equal(tag, 'Rejected')
      assert.ok(outcome.events.some((e) => e.includes('expire ')))
    } else {
      assert.equal(copies, 0)
      if (result._tag === 'Left' && result.error._tag === 'Suppressed') {
        const { error, suppressed } = result.error
        assert.equal(incident, 'both')
        assert.equal(error._tag, 'Rejected')
        assert.equal(suppressed.length, 1)
        assert.equal(suppressed[0].cause._tag, 'Jammed')
      } else assert.equal(tag, 'CleanupFailed')
    }
    return once(outcome)
  },
  { maxRuns: 100 },
)
assert.deepEqual(
  seen,
  new Set([
    'normal/Right',
    'lost receipt/Timeout',
    'expiry/Rejected',
    'jam/CleanupFailed',
    'both/CleanupFailed',
    'both/Suppressed',
  ]),
)
assert.equal(checked._tag, 'Right')
assert.equal(checked.value.runs, 20)
console.log(
  `${checked.value.runs} schedules replayed. One evening edition at most.`,
)

// The wire is busy after the ink is on the page. A failed flush must
// prevent retry even if it finishes before the editor reads the refusal.
async function printRun({ signal, gate }: Controls, grouped: boolean) {
  let copies = 0
  let closes = 0
  const result = await retry(
    { signal, attempts: 2, on: ['Busy'] },
    (office) => {
      const printed = Promise.withResolvers<void>()
      async function check() {
        await printed.promise
        await gate('check')
        return copies === 1 ? left({ _tag: 'Busy' }) : right(undefined)
      }
      async function* print() {
        yield* acquire(() => 'press', {
          release: async () => {
            await gate('flush')
            closes++
            return left({ _tag: 'Jam' })
          },
        })
        copies++
        printed.resolve()
        return copies
      }

      async function* readApprovalFirst() {
        const approval = office.fork(check)
        const edition = office.fork(print)
        return { check: yield* approval, print: yield* edition }
      }

      return grouped ? office.forkAll({ check, print }) : readApprovalFirst()
    },
  )
  return { copies, closes, result }
}

for (const grouped of [false, true]) {
  const run = (controls: Controls) => printRun(controls, grouped)
  const audit = await checkSchedules(run, async (outcome, replay) => {
    const traced = await schedule(run, { replay, trace: true })
    assert.equal(traced._tag, 'Right')
    assert.deepEqual(traced.value.outcome, outcome)
    assert.deepEqual(traced.value.snapshot?.pending, [])
    const { copies, closes, result } = outcome
    assert.equal(closes, copies)
    if (copies !== 1) return left({ _tag: 'Reprinted', copies })
    assert.equal(result._tag, 'Left')
    // A group can report the jam first. Reading approval first keeps
    // Busy primary, with the unread printer's jam attached exactly once.
    if (grouped && result.error._tag === 'CleanupFailed')
      return right(undefined)
    assert.deepEqual(result.error, {
      _tag: 'Suppressed',
      error: { _tag: 'Busy' },
      suppressed: [{ cause: { _tag: 'Rejected', cause: { _tag: 'Jam' } } }],
    })
    return right(undefined)
  })
  assert.deepEqual(audit, right({ runs: 2 }))
}
console.log('Busy wire, jammed press. Both release orders print one copy.')
