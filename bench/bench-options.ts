const target = process.env['BENCH_TARGET']
const workerRuntime = Object.hasOwn(process.versions, 'bun') ? 'bun' : 'node'
if (target !== undefined && workerRuntime !== target) {
  throw new Error(`Expected a ${target} benchmark worker, got ${workerRuntime}`)
}

export const readPositiveInt = (name: string, fallback: number): number => {
  const raw = process.env[name]
  if (raw === undefined) return fallback

  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback
}

export const benchOptions: {
  time: number
  warmupTime: number
  warmupIterations: number
} = {
  time: readPositiveInt('BENCH_TIME_MS', 3000),
  warmupTime: readPositiveInt('BENCH_WARMUP_TIME_MS', 1000),
  warmupIterations: readPositiveInt('BENCH_WARMUP_ITERATIONS', 1000),
}
