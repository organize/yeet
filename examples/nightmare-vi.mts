import assert from 'node:assert/strict'

import { left, scoped } from '../src/index.ts'

// The lease expires while the report is blocked. Nobody joins the renewer.
const printing = Promise.withResolvers<void>()
const jam = new Error('Rollback jammed')
const report = await scoped(async function* ({ signal }) {
  yield* signal.acquire(
    () => 'printer',
    () => {
      throw jam
    },
  )
  yield* signal.spawn(async () => {
    await printing.promise
    return left({ _tag: 'LeaseLost', printer: 7 })
  })
  const stopped = new Promise<void>((resolve) =>
    signal.addEventListener('abort', () => resolve(), { once: true }),
  )
  printing.resolve()
  await stopped
  return 'printed'
})

assert.equal(report._tag, 'Left')
assert.equal(report.error._tag, 'Suppressed')
const primary = report.error.error
assert.equal(primary._tag, 'LeaseLost')
assert.equal(primary.printer, 7)
assert.deepEqual(report.error.suppressed, [{ _tag: 'Rejected', cause: jam }])
console.log(
  'The Printer Lost Its Lease. Rollback jammed. Both failures accounted for.',
)
