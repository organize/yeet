import * as fc from 'fast-check'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function checkProperty<T>(
  name: string,
  property: fc.Property<T>,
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
  const replay =
    regression ??
    (path === undefined ? undefined : { seed: Number(seed), path })
  const evidence: { result?: fc.RunDetails<T> } = {}
  let message: string | undefined
  try {
    await fc.assert(property, {
      ...(replay
        ? { ...replay, numRuns: 1, endOnFailure: true }
        : {
            ...(runs === undefined ? {} : { numRuns: Number(runs) }),
            ...(seed === undefined ? {} : { seed: Number(seed) }),
          }),
      plugins: [
        () => ({
          onAllRunsComplete(result) {
            evidence.result = result
          },
        }),
      ],
    })
  } catch (error) {
    // Preserve the default reporter's counterexample, scheduler trace and cause.
    message = error instanceof Error ? error.message : String(error)
    throw error
  } finally {
    if (evidence.result)
      await writeReport(name, evidence.result, replay?.path, message)
  }
}

async function writeReport<T>(
  name: string,
  result: fc.RunDetails<T>,
  path: string | undefined,
  message: string | undefined,
) {
  const directory =
    process.env['FUZZ_REPORT_DIR'] ??
    (result.failed ? 'fuzz-results' : undefined)
  if (directory !== undefined) {
    const runtime = Object.hasOwn(process.versions, 'bun') ? 'bun' : 'node'
    const report = {
      property: name,
      runtime,
      seed: result.seed,
      path: result.counterexamplePath ?? path ?? null,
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
}
