import * as fc from 'fast-check'
import { setImmediate as flush } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'

import { createTrace } from './diagnostics.ts'
import { deadline, left, recover, retry, right, type Either } from './index.ts'
import { checkProperty } from './property.test-helper.ts'
import { assertTraceLifetimes } from './trace-invariants.test-helper.ts'

const failure = (cause: unknown) => ({ _tag: 'Rejected', cause })
function end(primary: unknown, defects: unknown[], value: number) {
  const [first, ...rest] = defects.map(failure)
  const error = primary ?? first
  if (!error) return { _tag: 'Right', value }
  const suppressed = primary ? defects.map(failure) : rest
  return {
    _tag: 'Left',
    error: suppressed.length
      ? { _tag: 'Suppressed', error, suppressed }
      : error,
  }
}

const attempt = fc.record({
  action: fc.constantFrom(
    'busy',
    'denied',
    'success',
    'throw',
    'reject',
    'abort',
  ),
  broken: fc.boolean(),
  delayed: fc.boolean(),
})

it('matches a retry state machine including failed releases and cancellation', async () => {
  await checkProperty(
    'retry-lifecycle',
    fc.asyncProperty(
      fc.array(attempt, { minLength: 1, maxLength: 12 }),
      fc.integer({ min: 1, max: 12 }),
      async (steps, attempts) => {
        const trace: string[] = []
        const request = new AbortController()
        let started = 0
        const result = await retry(
          { attempts, on: ['Busy'], signal: request.signal },
          async function* (signal) {
            const id = started++
            const step = steps[id % steps.length]!
            yield* signal.acquire(
              () => {
                trace.push(`open ${id}`)
                return id
              },
              async () => {
                if (step.delayed) await Promise.resolve()
                trace.push(`release ${id}`)
                if (step.broken) throw id
              },
            )
            if (step.action === 'abort') request.abort(id)
            signal.throwIfAborted()
            if (step.action === 'throw') throw 'body'
            if (step.action === 'reject') await Promise.reject('body')
            if (step.action === 'busy') return left({ _tag: 'Busy', id })
            if (step.action === 'denied') return left({ _tag: 'Denied', id })
            return id
          },
        )
        // Only a prefix of clean Busy outcomes permits another attempt.
        const plan = Array.from(
          { length: attempts },
          (_, i) => steps[i % steps.length]!,
        )
        const stop = plan.findIndex(
          (step) => step.broken || step.action !== 'busy',
        )
        const id = stop === -1 ? attempts - 1 : stop
        const last = plan[id]!
        const outcomes = {
          success: undefined,
          busy: { _tag: 'Busy', id },
          denied: { _tag: 'Denied', id },
          abort: { _tag: 'Aborted', reason: id },
          throw: failure('body'),
          reject: failure('body'),
        }
        expect(trace).toEqual(
          plan
            .slice(0, id + 1)
            .flatMap((_, i) => [`open ${i}`, `release ${i}`]),
        )
        expect(result.toJSON()).toEqual(
          end(outcomes[last.action], last.broken ? [id] : [], id),
        )
      },
    ),
  )
})

it('dispatches once even for prototype names and throwing recovery handlers', async () => {
  await checkProperty(
    'recover-dispatch',
    fc.asyncProperty(
      fc.constantFrom(
        'Missing',
        'toString',
        'constructor',
        '__proto__',
        'Rejected',
        'Aborted',
        'Suppressed',
      ),
      fc.boolean(),
      fc.boolean(),
      fc.jsonValue(),
      async (tag, installed, throws, cause) => {
        const original = left({ _tag: tag })
        let calls = 0
        const handler = () => {
          calls++
          if (throws) throw cause
          return right(7)
        }
        const handlers = installed ? { [tag]: handler } : {}
        // Untyped consumers can supply reserved keys. Check the runtime guard too.
        const run: (
          input: typeof original,
          map: object,
        ) => Either<unknown, unknown> = recover
        const result = run(original, handlers)
        const matched =
          installed &&
          ['Missing', 'toString', 'constructor', '__proto__'].includes(tag)
        expect(calls).toBe(Number(matched))
        if (!matched) expect(result).toBe(original)
        else
          expect(result.toJSON()).toEqual(
            end(throws ? failure(cause) : undefined, [], 7),
          )
      },
    ),
  )
})

const events = ['complete', 'cancel', 'expire'] as const
const schedules = events.flatMap((a) =>
  events
    .filter((b) => a !== b)
    .map((b) => [a, b, events.find((c) => c !== a && c !== b)!]),
)

it.each([false, true])(
  'checks every order of body settlement, parent cancellation and expiry against a first-event model (traced=%s)',
  async (traced) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let checked = 0
      for (const order of schedules) {
        for (const action of ['success', 'domain', 'defect'] as const) {
          for (const broken of [true, false]) {
            const request = new AbortController()
            const gate = Promise.withResolvers<void>()
            const release = Promise.withResolvers<void>()
            const trace: string[] = []
            const recording = traced ? createTrace(request) : undefined
            const job = deadline(
              { ms: 5, signal: recording?.signal ?? request.signal },
              async function* (signal) {
                yield* signal.acquire(
                  () => 1,
                  async () => {
                    trace.push('release')
                    await release.promise
                    if (broken) throw 'cleanup'
                  },
                )
                await gate.promise
                if (action === 'defect') throw 'body'
                if (action === 'domain') return left({ _tag: 'Denied' })
                return 7
              },
            ).then((result) => {
              trace.push('settled')
              return result
            })
            await flush()
            for (const event of order) {
              if (event === 'complete') gate.resolve()
              if (event === 'cancel') request.abort('parent')
              if (event === 'expire') vi.advanceTimersByTime(5)
              await flush()
            }
            expect(trace).toEqual(['release'])
            if (recording)
              expect(recording.pending().map((event) => event.kind)).toEqual([
                'deadline',
                'release',
              ])
            release.resolve()
            const result = await job
            if (recording) assertTraceLifetimes(recording.snapshot())
            const body =
              action === 'success'
                ? undefined
                : action === 'domain'
                  ? { _tag: 'Denied' }
                  : failure('body')
            const primary =
              order[0] === 'complete'
                ? body
                : order[0] === 'cancel'
                  ? { _tag: 'Aborted', reason: 'parent' }
                  : { _tag: 'Timeout', ms: 5 }
            const defects = []
            if (order[0] !== 'complete' && action === 'defect')
              defects.push('body')
            if (broken) defects.push('cleanup')
            expect(
              result.toJSON(),
              JSON.stringify({ order, action, broken }),
            ).toEqual(end(primary, defects, 7))
            expect(trace).toEqual(['release', 'settled'])
            expect(vi.getTimerCount()).toBe(0)
            checked++
          }
        }
      }
      expect(checked).toBe(36)
    } finally {
      vi.useRealTimers()
    }
  },
)

it('rejects invalid budgets as data without starting work', async () => {
  const invalid = fc.oneof(
    fc.constantFrom(
      Number.NaN,
      Infinity,
      -Infinity,
      -1,
      0.5,
      Number.MAX_SAFE_INTEGER + 1,
    ),
    fc.double(),
  )
  await checkProperty(
    'invalid-budgets',
    fc.asyncProperty(invalid, async (value) => {
      let calls = 0
      const body = async function* () {
        calls++
        return yield* right(1)
      }
      const outcomes = []
      if (!Number.isInteger(value) || value < 0 || value > 2147483647) {
        outcomes.push(await deadline({ ms: value }, body))
        outcomes.push(
          await retry({ attempts: 1, on: [], backoffMs: value }, body),
        )
      }
      if (!Number.isSafeInteger(value) || value < 1)
        outcomes.push(await retry({ attempts: value, on: [] }, body))
      for (const result of outcomes)
        expect(result).toMatchObject({
          _tag: 'Left',
          error: { _tag: 'Rejected', cause: expect.any(RangeError) },
        })
      expect(calls).toBe(0)
    }),
  )
})
