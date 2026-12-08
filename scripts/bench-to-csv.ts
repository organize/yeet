import type { JsonTestResults } from 'vitest/node'

import { readFile, writeFile } from 'node:fs/promises'

const RESULT_HEADER = 'suite,name,hz,mean_ms,p75_ms,p99_ms,rme_pct,samples'
const DEFAULT_INPUT = 'bench-results.json'
const DEFAULT_OUTPUT = 'bench-results.csv'
const input =
  process.env['BENCH_OUTPUT_JSON'] ?? process.argv[2] ?? DEFAULT_INPUT
const output =
  process.env['BENCH_OUTPUT_CSV'] ??
  process.argv[3] ??
  defaultCsvPath(input, DEFAULT_OUTPUT)
const target = process.env['BENCH_TARGET']
const runtimeVersion = process.env['BENCH_RUNTIME_VERSION']
const includeTargetColumns =
  target !== undefined || runtimeVersion !== undefined

interface Measurement {
  name: string
  hz: number
  mean: number
  p75: number
  p99: number
  rme: number
  sampleCount: number
}

interface LegacyReport {
  files: Array<{
    groups: Array<{ fullName: string; benchmarks: Measurement[] }>
  }>
}

function* measurements(report: JsonTestResults | LegacyReport) {
  if ('files' in report) {
    for (const file of report.files) yield* file.groups
    return
  }
  if (!report.success) throw new Error('Benchmark suite failed')

  for (const file of report.testResults) {
    for (const group of file.assertionResults) {
      if (group.status !== 'passed') continue
      const entries = group.benchmarks.flatMap((result) => result.tasks)
      if (!entries.length)
        throw new Error(`No measurements for ${group.fullName}`)
      yield {
        fullName: group.fullName,
        benchmarks: entries.map(({ name, latency }) => ({
          name,
          hz: 1000 / latency.mean,
          mean: latency.mean,
          p75: latency.p75,
          p99: latency.p99,
          rme: latency.rme,
          sampleCount: latency.samplesCount,
        })),
      }
    }
  }
}

const report: JsonTestResults | LegacyReport = JSON.parse(
  await readFile(input, 'utf8'),
)
const rows: string[] = []
const targetColumns = includeTargetColumns
  ? [csv(target ?? ''), csv(runtimeVersion ?? '')]
  : []
for (const group of measurements(report)) {
  for (const bench of group.benchmarks) {
    rows.push(
      [
        ...targetColumns,
        csv(group.fullName),
        csv(bench.name),
        bench.hz.toFixed(0),
        bench.mean.toFixed(7),
        bench.p75.toFixed(7),
        bench.p99.toFixed(7),
        bench.rme.toFixed(2),
        String(bench.sampleCount),
      ].join(','),
    )
  }
}

if (!rows.length) throw new Error('Benchmark report contains no measurements')

const header = includeTargetColumns
  ? `target,runtime,${RESULT_HEADER}`
  : RESULT_HEADER

await writeFile(output, `${[header, ...rows].join('\n')}\n`)
console.log(`bench results written to ${output}`)

function defaultCsvPath(inputPath: string, fallback: string): string {
  return inputPath.endsWith('.json')
    ? `${inputPath.slice(0, -'.json'.length)}.csv`
    : fallback
}

function csv(value: string): string {
  return `"${value.replaceAll('"', '""')}"`
}
