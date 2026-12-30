import assert from 'node:assert/strict'

import { measure as sample } from './measure.ts'

type Run = (log: string[]) => Promise<
  | {
      _tag: 'Right'
      value: { stamp: { serial: number }; receipt: { paid: number } }
    }
  | { _tag: 'Left'; error: { _tag: string } }
>

// Invoked by examples/nightmare-passport.mts after comparing exits and logs.
export async function measure(
  name: string,
  path: 'success' | 'busy+jam',
  run: Run,
): Promise<void> {
  const expected = path === 'success' ? 6 : -1
  async function batch(iterations: number) {
    let total = 0
    for (let i = 0; i < iterations; i++) {
      const log: string[] = []
      const result = await run(log)
      if (log.at(-1) !== 'close') throw new Error('Office left open')
      total +=
        result._tag === 'Right'
          ? result.value.stamp.serial + result.value.receipt.paid
          : result.error._tag === 'Suppressed'
            ? -1
            : 0
    }
    assert.equal(total, expected * iterations)
  }

  await sample(name, path, () => run([]), batch)
}
