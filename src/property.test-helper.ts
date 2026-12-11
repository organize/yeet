import * as fc from 'fast-check'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function checkProperty<T>(
  name: string,
  property: fc.IAsyncProperty<T>,
  regression?: { seed: number; path: string },
): Promise<void> {
  const seed = process.env['FC_SEED']
  const path = process.env['FC_PATH']
  const runs = process.env['FC_RUNS']
  if (
    runs !== undefined &&
    (!/^\d+$/.test(runs) ||
      !Number.isSafeInteger(Number(runs)) ||
      Number(runs) < 1)
  )
    throw new Error('FC_RUNS must be a positive safe integer')
  if (path !== undefined && seed === undefined)
    throw new Error('FC_PATH requires FC_SEED')
  if (
    seed !== undefined &&
    (!/^-?\d+$/.test(seed) || (Number(seed) | 0) !== Number(seed))
  )
    throw new Error('FC_SEED must be a signed 32-bit integer')
  const result = await fc.check(
    property,
    regression
      ? { ...regression, numRuns: 1, endOnFailure: true }
      : {
          ...(runs === undefined ? {} : { numRuns: Number(runs) }),
          ...(seed === undefined ? {} : { seed: Number(seed) }),
          ...(path === undefined
            ? {}
            : { path, numRuns: 1, endOnFailure: true }),
        },
  )
  const message = result.failed
    ? await fc.asyncDefaultReportMessage(result)
    : undefined
  const directory =
    process.env['FUZZ_REPORT_DIR'] ??
    (result.failed ? 'fuzz-results' : undefined)
  if (directory !== undefined) {
    const runtime = Object.hasOwn(process.versions, 'bun') ? 'bun' : 'node'
    const report = {
      property: name,
      runtime,
      seed: result.seed,
      path: result.counterexamplePath ?? regression?.path ?? path ?? null,
      failed: result.failed,
      runs: result.numRuns,
      shrinks: result.numShrinks,
      fastCheck: fc.__version,
      message,
    }
    await mkdir(directory, { recursive: true })
    await writeFile(
      join(
        directory,
        `${runtime}-${name}-${result.seed}-${result.failed ? 'failed' : 'passed'}.json`,
      ),
      `${JSON.stringify(report, null, 2)}\n`,
    )
  }
  if (result.failed)
    throw new Error(message, {
      cause: result.errorInstance,
    })
}
