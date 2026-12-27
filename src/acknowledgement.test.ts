import { expect, it } from 'vitest'

import { acquire, left, retry, right } from './index.ts'
import { checkSchedules, compareSchedules, type Controls } from './testing.ts'

function checkout(stableKey: boolean) {
  return async ({ choose, signal, sleep, abort, now }: Controls) => {
    const charges: number[] = []
    const accepted = new Set<string>()
    const closed: number[] = []
    let attempts = 0
    let firstReply = 'ready'

    const result = await retry(
      { attempts: 2, on: ['LostReply', 'Refused'], signal },
      async function* () {
        const connection = yield* acquire(() => ++attempts, {
          async release(id) {
            if (
              id === 1 &&
              (await choose.at('shutdown', { stay: false, stop: true }))
            )
              abort('closing time')
            await sleep(1)
            closed.push(id)
            return right(undefined)
          },
        })

        const reply =
          connection === 1
            ? await choose.at('bank', {
                ready: 'ready',
                refused: 'refused',
                lost: 'lost',
                delayed: 'delayed',
              })
            : 'ready'
        if (connection === 1) firstReply = reply
        if (reply === 'refused') return yield* left({ _tag: 'Refused' })

        const key = stableKey ? 'fare' : `fare-${connection}`
        if (!accepted.has(key)) {
          accepted.add(key)
          charges.push(70)
        }
        if (reply === 'lost') return yield* left({ _tag: 'LostReply' })
        if (reply === 'delayed') await sleep(10)
        return 'paid'
      },
    )
    return {
      result,
      charges,
      closed,
      elapsed: now(),
      firstReply,
      stopped: signal.aborted,
    }
  }
}

it('joins cleanup even when the caller leaves before the bank gets another chance', async () => {
  const report = await checkSchedules(checkout(true), (outcome) => {
    const { stopped, firstReply } = outcome
    const refused = firstReply === 'refused'
    const delayed = firstReply === 'delayed'
    const repeated = !stopped && (refused || firstReply === 'lost')
    expect(outcome.charges).toEqual(stopped && refused ? [] : [70])
    expect(outcome.closed).toEqual(repeated ? [1, 2] : [1])
    expect(outcome.elapsed).toBe(outcome.closed.length + (delayed ? 10 : 0))
    if (stopped && (refused || firstReply === 'lost'))
      expect(outcome.result).toMatchObject({
        _tag: 'Left',
        error: { _tag: 'Aborted' },
      })
    else expect(outcome.result).toEqual(right('paid'))
    return right(undefined)
  })
  expect(report).toEqual(right({ runs: 8 }))
})

it('finds a double debit behind two identical receipts', async () => {
  const report = await compareSchedules(checkout(true), checkout(false), {
    shrink: true,
    maxContrasts: 8,
  })
  expect(report).toMatchObject({
    error: {
      _tag: 'Violation',
      outcome: { result: right('paid'), charges: [70], closed: [1, 2] },
      error: {
        _tag: 'Changed:charges',
        index: 1,
        actual: { result: right('paid'), charges: [70, 70], closed: [1, 2] },
      },
      contrast: {
        passing: {
          index: 1,
          outcome: {
            stopped: true,
            firstReply: 'lost',
            charges: [70],
            closed: [1],
          },
        },
      },
    },
  })
})
