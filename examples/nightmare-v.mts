import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'

import { attempt, either, left, right, scoped } from '../src/index.ts'

// The museum has digitized its collection of blank paper. The auditor
// approves the header, the archivist signs every byte, and a tape drive
// with room for two outstanding blocks determines the speed of history.
const pages = 10_000
const capacity = 2
const rollback = new Error('Tape drive refuses to rewind')
const eject = new Error('Cabinet key snapped')

async function upload(mode: 'archive' | 'forgery' | 'full') {
  const rewind = Promise.withResolvers<void>()
  const receipt = Promise.withResolvers<void>()
  const staged: Buffer[] = []
  const events: string[] = []
  let pulls = 0
  let inspected = 0
  let hashed = 0
  let peakUnwritten = 0
  let committed = false
  let digestClosed = false

  async function* scan(signal: AbortSignal) {
    try {
      while (pulls < pages) {
        signal.throwIfAborted()
        pulls++
        peakUnwritten = Math.max(peakUnwritten, pulls - staged.length)
        yield Buffer.from(
          pulls === 1
            ? mode === 'forgery'
              ? 'GIF89a'
              : '%PDF-1.7\n'
            : `blank ${pulls}\n`,
        )
      }
    } finally {
      events.push('scanner off')
    }
  }

  const job = scoped(async function* ({ signal }) {
    const tape = yield* signal.acquire(
      () => staged,
      (blocks) => {
        events.push(committed ? 'seal' : 'discard')
        if (!committed) blocks.length = 0
        if (mode === 'forgery') throw eject
      },
    )
    const catalog = yield* await signal.broadcast(
      scan,
      {
        async format(chunks) {
          for await (const header of chunks) {
            inspected++
            if (header.toString().startsWith('%PDF-')) return 'PDF' as const
            return left({ _tag: 'UnsupportedFormat', magic: header.toString() })
          }
          throw new Error('Empty upload')
        },
        async digest(chunks, child) {
          const hash = createHash('sha256')
          try {
            for await (const block of chunks) {
              hash.update(block)
              hashed++
              // New reel: the archivist needs a physical receipt before signing
              // the next batch. Only cancellation can unblock a failed mount.
              if (hashed === 257 && !child.aborted) {
                child.addEventListener('abort', () => receipt.resolve(), {
                  once: true,
                })
                await receipt.promise
              }
            }
            return hash.digest('hex')
          } finally {
            digestClosed = true
          }
        },
        async staged(chunks, child) {
          child.addEventListener('abort', () => rewind.resolve(), {
            once: true,
          })
          await rewind.promise
          if (child.aborted) {
            events.push('rewind failed')
            throw rollback
          }
          return await either(async function* () {
            for await (const block of chunks) {
              const page = tape.length + 1
              yield* attempt(
                () => {
                  child.throwIfAborted()
                  if (mode === 'full' && page === 257)
                    throw new Error('End of tape')
                  tape.push(block)
                  if (page === 257) receipt.resolve()
                },
                () => ({ _tag: 'OutOfTape', page }),
              )
            }
            return tape.length
          })
        },
      },
      { maxLag: capacity },
    )
    assert.equal(catalog.staged, pages)
    assert.equal(
      catalog.digest,
      createHash('sha256').update(Buffer.concat(tape)).digest('hex'),
    )
    committed = true
    return catalog.format
  })

  if (mode !== 'forgery') {
    // Let every runnable microtask drain while the tape drive is offline.
    await setImmediate()
    assert.equal(pulls, capacity)
    assert.equal(hashed, capacity)
    assert.equal(staged.length, 0)
    rewind.resolve()
  }
  const outcome = await job
  assert.equal(inspected, 1)
  assert.ok(digestClosed)
  assert.ok(
    peakUnwritten <= capacity + 1,
    `${mode}: ${peakUnwritten} unwritten including one in flight`,
  )
  assert.equal(events.filter((event) => event === 'scanner off').length, 1)
  assert.ok(events.indexOf('scanner off') < events.length - 1)
  if (mode === 'archive') {
    assert.deepEqual(outcome, right('PDF'))
    assert.deepEqual(events, ['scanner off', 'seal'])
    assert.equal(pulls, pages)
    assert.equal(hashed, pages)
    assert.equal(staged.length, pages)
    for (let i = 1; i < pages; i++)
      assert.equal(staged[i]?.toString(), `blank ${i + 1}\n`)
  } else {
    assert.equal(outcome._tag, 'Left')
    assert.equal(committed, false)
    assert.equal(staged.length, 0)
    assert.equal(events.at(-1), 'discard')
    if (mode === 'forgery') {
      assert.ok(pulls <= capacity)
      assert.deepEqual(outcome.error, {
        _tag: 'Suppressed',
        error: { _tag: 'UnsupportedFormat', magic: 'GIF89a' },
        suppressed: [
          { _tag: 'Rejected', cause: rollback },
          { _tag: 'Rejected', cause: eject },
        ],
      })
    } else {
      assert.ok(pulls >= 257 && pulls <= 257 + capacity)
      assert.deepEqual(outcome.error, { _tag: 'OutOfTape', page: 257 })
    }
  }
}

await upload('archive')
await upload('forgery')
await upload('full')
console.log(
  'The Auditor Only Read the Header. 10,000 blank pages authenticated. The animated GIF of the curator was declined.',
)
