import assert from 'node:assert/strict'
import { once } from 'node:events'

import { attempt, left, right, scoped } from '../src/index.ts'
import { ndjson } from '../src/stream.ts'

// The Ministry of Paperless Government has ordered 10,000 copies of
// “How to cancel a print job”. Only the lease holder may put ink on paper.
// The first three copies have reached three different points of no return.
type Ending = 'lost' | 'offline' | 'evacuate' | 'print'
const printer = 7

type Order = readonly [number, number, number]

async function run(ending: Ending, order: Order, firstDefect: 1 | 3) {
  const failed = Promise.withResolvers<void>()
  const failureOrder: number[] = []
  const request = new AbortController()
  const trouble = ending !== 'print'
  const pages = trouble ? 10_000 : 60
  const ready = Promise.withResolvers<void>()
  const opened = new Set<number>()
  const released = new Set<number>()
  const used = new Set<number>()
  const inked = new Set<number>()
  const milestones = new Set<string>()
  const events: string[] = []
  const defects = [
    new Error('Ink drain blocked'),
    new Error('Encoder refused to park'),
    new Error('Rollback jammed'),
  ] as const
  let malformed = 0
  let requested = 0
  let sourceClosed = 0
  let printerClosed = false
  let staleTouches = 0

  // The technician sees failures in wall-clock order. The incident record
  // must still list workers in manifest order, then the printer itself.
  async function breakPart(page: 1 | 3): Promise<never> {
    if (page !== firstDefect) await failed.promise
    failureOrder.push(page)
    failed.resolve()
    throw page === 1 ? defects[0] : defects[1]
  }

  function arrive(stage: string) {
    milestones.add(stage)
    if (milestones.size === 3) ready.resolve()
  }
  function touch() {
    if (printerClosed) staleTouches++
  }

  async function* manifest() {
    try {
      yield Buffer.from('not even the right ministry\n')
      while (requested < pages) {
        const page = order[requested] ?? requested + 1
        requested++
        const row = Buffer.from(`${JSON.stringify({ page, seal: '🏛️' })}\n`)
        // The fax splits the official seal inside a UTF-8 code point.
        const cut = row.indexOf('🏛️') + 1
        yield row.subarray(0, cut)
        yield row.subarray(cut)
      }
    } finally {
      touch()
      sourceClosed++
      events.push('manifest closed')
    }
  }

  const report = await scoped(request.signal, async function* ({ signal }) {
    yield* signal.acquire(
      () => printer,
      () => {
        events.push('printer closed')
        printerClosed = true
        if (trouble) throw defects[2]
      },
    )

    // Nobody joins this handle. Renewal failure still owns the entire run.
    yield* signal.spawn(async (lease) => {
      try {
        if (!trouble) {
          await once(lease, 'abort')
          return right(undefined)
        }
        await ready.promise
        if (ending === 'evacuate') {
          request.abort('Fire drill')
          return right(undefined)
        }
        if (ending === 'offline') throw new Error('Lease server unplugged')
        return left({ _tag: 'LeaseLost', printer })
      } finally {
        touch()
        events.push('renewal stopped')
      }
    })

    const queue = signal.forkEach(
      ndjson(manifest(), { signal, fatal: true, maxLineBytes: 128 }),
      { concurrency: 3 },
      async (row, child) => {
        return await scoped(child, async function* ({ signal: worker }) {
          const job = yield* row
          assert.ok(
            job && typeof job === 'object' && 'page' in job && 'seal' in job,
          )
          assert.equal(job.seal, '🏛️')
          const page = job.page
          assert.ok(typeof page === 'number')
          const tray = yield* worker.acquire(
            async (owner) => {
              if (trouble && page === 2) {
                arrive('tray opening')
                await once(owner, 'abort')
                events.push('late tray opened')
              }
              touch()
              assert.ok(!opened.has(page))
              opened.add(page)
              return page
            },
            async (id) => {
              touch()
              assert.ok(!released.has(id))
              released.add(id)
              if (trouble && id === 1) await breakPart(1)
            },
          )
          used.add(tray)
          if (trouble && page === 1) {
            arrive('waiting for ink')
            await once(worker, 'abort')
          }
          if (trouble && page === 3) {
            yield* await worker.fork(async (encoder) => {
              arrive('encoder running')
              await once(encoder, 'abort')
              touch()
              events.push('encoder parked badly')
              return await breakPart(3)
            })
          }
          return yield* attempt(() => {
            touch()
            worker.throwIfAborted()
            inked.add(tray)
            return tray
          })
        })
      },
    )
    const delivered: number[] = []
    for await (const { result } of queue) {
      if (result._tag === 'Left' && result.error._tag === 'ParseError') {
        malformed++
        continue
      }
      delivered.push(yield* result)
    }
    return delivered.length
  })

  assert.equal(malformed, 1)
  assert.equal(sourceClosed, 1)
  assert.equal(staleTouches, 0)
  assert.equal(events.at(-1), 'printer closed')
  assert.equal(events.filter((event) => event === 'renewal stopped').length, 1)
  assert.deepEqual(released, opened)
  if (ending === 'print') {
    assert.deepEqual(report, right(pages))
    assert.equal(requested, pages)
    assert.equal(inked.size, pages)
    assert.deepEqual(used, inked)
    return
  }

  assert.equal(requested, 3)
  assert.deepEqual(opened, new Set([1, 2, 3]))
  assert.deepEqual(used, new Set([1, 3]))
  assert.equal(inked.size, 0)
  assert.equal(report._tag, 'Left')
  assert.equal(report.error._tag, 'Suppressed')
  const primary = report.error.error
  if (ending === 'lost') {
    assert.equal(primary._tag, 'LeaseLost')
    assert.equal(primary.printer, 7)
  } else if (ending === 'evacuate') {
    assert.deepEqual(primary, { _tag: 'Aborted', reason: 'Fire drill' })
  } else {
    assert.equal(primary._tag, 'Rejected')
    assert.deepEqual(primary.cause, new Error('Lease server unplugged'))
  }
  assert.deepEqual(failureOrder, firstDefect === 1 ? [1, 3] : [3, 1])
  const expected =
    order.indexOf(1) < order.indexOf(3)
      ? defects
      : [defects[1], defects[0], defects[2]]
  assert.deepEqual(
    report.error.suppressed,
    expected.map((cause) => ({ _tag: 'Rejected', cause })),
    `ending=${ending} manifest=${order.join(',')} firstDefect=${firstDefect}`,
  )
}

const orders: Order[] = [
  [1, 2, 3],
  [1, 3, 2],
  [2, 1, 3],
  [2, 3, 1],
  [3, 1, 2],
  [3, 2, 1],
]
for (const ending of ['lost', 'offline', 'evacuate'] as const) {
  for (const order of orders) {
    await run(ending, order, 1)
    await run(ending, order, 3)
  }
  console.log(
    `${ending}: 12 schedules. Zero pages printed. 9,997 orders unread. Three maintenance tickets per incident.`,
  )
}
await run('print', [1, 2, 3], 1)
console.log(
  'The Printer Lost Its Lease. Control run printed all 60 cancellation instructions.',
)
