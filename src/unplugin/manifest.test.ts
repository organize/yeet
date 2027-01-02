import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

import { transformYeet } from './transform.ts'

it('replays the interpreted ferry against the optimized purser on both sides of every race', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const file = 'examples/nightmare-manifest.mts'
  const source = readFileSync(join(root, file), 'utf8')
  const result = transformYeet(source, file, {
    moduleNames: ['../src/index.ts'],
  })
  expect(result).not.toBeNull()
  const code = result!.code
  // A pass-through would also agree with the interpreter.
  expect(code).not.toMatch(/\b(?:recover|either|ensure)\(/)
  expect(code.match(/\bissueCredit\(/g)).toHaveLength(1)

  // Keep the relative imports intact. Running the actual programs exercises
  // their independent ledger and release assertions before the comparison.
  const dir = mkdtempSync(join(root, '.yeet-ferry-'))
  try {
    writeFileSync(
      join(dir, 'reference.mts'),
      `${source}\nexport { repaired, refund }\n`,
    )
    const candidate = join(dir, 'optimized.mts')
    writeFileSync(
      candidate,
      `${code}
      import { repaired as original, refund as interpreted } from './reference.mts'
      // The 96 sailings all have matching fares. A stale amount must still be refused.
      for (const credit of [interpreted, refund]) {
        const writes = [fare.cents, -1]
        assert.deepEqual(credit(writes, fare), left({ _tag: 'DisputedFare', paid: 1, due: fare.cents }))
        assert.deepEqual(writes, [fare.cents, -1])
      }
      assert.deepEqual(await compareSchedules(original, repaired), right({ runs: 96 }))
    `,
    )
    execFileSync(process.execPath, [candidate])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
