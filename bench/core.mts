import assert from 'node:assert/strict'
import { createHook } from 'node:async_hooks'

import { capture, type ScopeSignal } from '../src/async.ts'
import { attempt } from '../src/attempt.ts'
import {
  all,
  collect,
  firstOf,
  either,
  scoped,
  deadline,
  retry,
} from '../src/combinators.ts'
import { type Either, type Right, left, right } from '../src/either.ts'
import { acquire } from '../src/index.ts'

const inputs = Array.from({ length: 32 }, (_, i) => right(i))
const mixed = inputs.map((value, i): Right<number> | Promise<Right<number>> =>
  i === 0 ? Promise.resolve(value) : value,
)
const interleaved = inputs.map(
  (value, i): Right<number> | Promise<Right<number>> =>
    i % 8 === 4 ? Promise.resolve(value) : value,
)
const promised = inputs.map(async (value) => value)
const counts = process.argv.includes('--promises')
const iterations = 16_384

async function measure(
  label: string,
  run: () => Promise<number>,
  expected: number,
) {
  async function sample() {
    const start = performance.now()
    const checksum = await run()
    assert.equal(checksum, iterations * expected)
    return (iterations * 1000) / (performance.now() - start)
  }
  for (let i = 0; i < 3; i++) await sample()
  if (counts) {
    let n = 0
    const hook = createHook({
      init(_, type) {
        if (type === 'PROMISE') n++
      },
    })
    hook.enable()
    try {
      await sample()
    } finally {
      hook.disable()
    }
    console.log(label, (n / iterations).toFixed(2), 'promises/unit')
    return
  }
  const rates = []
  for (let i = 0; i < 7; i++) rates.push(await sample())
  console.log(label, Math.round(rates.sort((a, b) => a - b)[3]!), 'units/s')
}

if (process.argv.includes('--all')) {
  // Isolate selection from the cost of running a scope. Use the same
  // domain object for a refusal and a release to exercise provenance.
  const busy = left({ _tag: 'Busy' })
  const flush = { _tag: 'Flush' } as const
  const released = await scoped(async function* () {
    yield* acquire(() => 1, { release: () => left(flush) })
  })
  assert.equal(released._tag, 'Left')
  for (const [label, batch] of [
    ['success', inputs],
    ['first-of-32', [busy, ...inputs.slice(1)]],
    ['refusal', [busy, left(flush)]],
    ['release', [busy, released]],
  ] as const) {
    await measure(
      label,
      async () => {
        let count = 0
        for (let i = 0; i < iterations; i++) {
          const result = all(batch)
          if (result._tag === 'Left') count++
        }
        return count
      },
      label === 'success' ? 0 : 1,
    )
  }
} else if (process.argv.includes('--sequences')) {
  const rows = inputs.map((item, index) => (index < 2 ? left('miss') : item))
  function* candidates() {
    yield* rows
  }
  for (const [name, source] of [
    ['array', () => rows],
    ['iterator', () => rows.values()],
    ['generator', () => candidates],
  ] as const) {
    await measure(
      `firstOf-${name}`,
      async () => {
        let total = 0
        for (let i = 0; i < iterations; i++) {
          const win = firstOf(source())
          if (win._tag === 'Right') total += win.value
        }
        return total
      },
      2,
    )
    await measure(
      `collect-${name}`,
      async () => {
        let total = 0
        for (let i = 0; i < iterations; i++) {
          const parts = collect(source())
          total += parts.values[29]! + parts.failures.length
        }
        return total
      },
      33,
    )
  }
} else if (process.argv.includes('--bounds')) {
  const { importBenchPair, cleanupBenchFixtures } =
    await import('./bench-fixture.ts')
  const source = `
    import { either, recover, right, left } from ${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)}
    const inputs = [right(1),left({_tag:'Missing',id:1}),left({_tag:'Denied'})]
    export function lookup(i) {
      return either(function*(){
        const n = yield* recover(inputs[i], { Missing: e => right(e.id) })
        return n + 1
      })
    }
    export function lookupAsync(i) {
      return either(async function*(){
        const n = yield* recover(inputs[i], { Missing: e => right(e.id) })
        return n + 1
      })
    }
  `
  type Lookup = Either<unknown, number>
  try {
    const pair = await importBenchPair<{
      lookup: (i: number) => Lookup
      lookupAsync: (i: number) => Promise<Lookup>
    }>(source, 'recover')
    for (const [name, { lookup, lookupAsync }] of Object.entries(pair)) {
      await measure(
        `${name}-recover`,
        async () => {
          let sum = 0
          for (let i = 0; i < iterations; i++) {
            for (let j = 0; j < 3; j++) {
              const result = lookup(j)
              sum += result._tag === 'Right' ? result.value : -1
            }
          }
          return sum
        },
        3,
      )
      await measure(
        `${name}-recover-async`,
        async () => {
          let sum = 0
          for (let i = 0; i < iterations; i++) {
            const result = await lookupAsync(i % 2)
            sum += result._tag === 'Right' ? result.value : -1
          }
          return sum
        },
        2,
      )
    }
  } finally {
    await cleanupBenchFixtures()
  }
  const busy = left({ _tag: 'Busy' })
  const policy = { attempts: 3, on: ['Busy'] } as const
  // oxlint-disable-next-line require-yield
  async function* read(): AsyncGenerator<typeof busy, number> {
    return 1
  }
  async function* blocked() {
    return yield* busy
  }
  async function* leased() {
    return yield* acquire(
      () => 1,
      () => {},
    )
  }
  async function* lookup(signal: ScopeSignal) {
    let calls = 0
    return yield* await retry(
      async function* () {
        const id = yield* acquire(
          () => ++calls,
          () => {},
        )
        if (id < 3) return yield* busy
        return id
      },
      { ...policy, signal },
    )
  }
  // Keep the measured promise count free of harness wrappers.
  const success = () => right(1)
  const start = async (s: ScopeSignal) => s.fork(success)
  const join = async (s: ScopeSignal) => s.fork(success).join()
  for (const [name, run, expected] of [
    ['scoped', () => scoped(read), 1],
    ['fork-async-return', () => scoped(start), 1],
    ['fork-async-join', () => scoped(join), 1],
    ['deadline', () => deadline({ ms: 60000 }, read), 1],
    ['deadline-resource', () => deadline({ ms: 60000 }, leased), 1],
    ['expired', () => deadline({ ms: 0 }, read), -1],
    ['retry-success', () => retry(read, policy), 1],
    ['retry-exhausted', () => retry(blocked, policy), -1],
    ['deadline-retry-resource', () => deadline({ ms: 60000 }, lookup), 3],
  ] as const) {
    await measure(
      name,
      async () => {
        let sum = 0
        for (let i = 0; i < iterations; i++) {
          const result = await run()
          sum += result._tag === 'Right' ? result.value : -1
        }
        return sum
      },
      expected,
    )
  }
} else if (process.argv.includes('--attempt-optimizer')) {
  const { importBenchPair, cleanupBenchFixtures } =
    await import('./bench-fixture.ts')
  const source = `
    import { either, attempt, left, right } from ${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)}
    const read = async n => n + 1
    const write = async n => {
      if (!n) throw 'offline'
      return n
    }
    export function settled(n) {
      return either(async function* () {
        const cents = yield* right(n + 1)
        if (!cents) { return yield* left({ _tag: 'Failed', cause: 'offline' }) }
        return yield* right(cents)
      })
    }
    const saved = (fn, map) => attempt(fn, map)
    export function wrapped(n) {
      return either(async function* () {
        const cents = yield* saved(() => read(n))
        return yield* saved(() => write(cents), cause => ({ _tag: 'Failed', cause }))
      })
    }
    export function post(n) {
      return either(async function* () {
        const cents = yield* attempt(() => read(n))
        return yield* attempt(() => write(cents), cause => ({ _tag: 'Failed', cause }))
      })
    }
  `
  try {
    type Post = (n: number) => Promise<Either<unknown, number>>
    const pair = await importBenchPair<{
      post: Post
      wrapped: Post
      settled: Post
    }>(source, 'attempt')
    for (const variant of ['post', 'wrapped', 'settled'] as const) {
      for (const [label, n] of [
        ['success', 0],
        ['failure', -1],
      ] as const) {
        for (const [name, fixture] of Object.entries(pair)) {
          const post = fixture[variant]
          assert.deepStrictEqual(await post(n), await pair.runtime.post(n))
          await measure(
            `${variant}-${name}-${label}`,
            async () => {
              let total = 0
              for (let i = 0; i < iterations; i++) {
                const result = await post(n)
                total += result._tag === 'Right' ? result.value : -1
              }
              return total
            },
            label === 'success' ? 1 : -1,
          )
        }
      }
    }
  } finally {
    await cleanupBenchFixtures()
  }
} else if (process.argv.includes('--attempt')) {
  const offline = new Error('offline')
  const success = async () => 1
  const failure = async (): Promise<number> => {
    throw offline
  }
  for (const [label, work] of [
    ['success', success],
    ['failure', failure],
  ] as const) {
    for (const [name, body] of [
      [
        'capture',
        async function* () {
          return yield* await capture(work)
        },
      ],
      [
        'attempt',
        async function* () {
          return yield* attempt(work)
        },
      ],
    ] as const) {
      await measure(
        `${name}-${label}`,
        async () => {
          let total = 0
          for (let i = 0; i < iterations; i++) {
            const result = await either(body)
            if (result._tag === 'Right') total += result.value
            else if (result.error.cause === offline) total--
          }
          return total
        },
        label === 'success' ? 1 : -1,
      )
    }
  }
} else if (process.argv.includes('--heap')) {
  const gc = globalThis.gc
  if (!gc) throw new Error('run with node --expose-gc')
  function heapUsed() {
    gc!()
    return process.memoryUsage().heapUsed
  }
  for (const length of [5_000, 100_000, 100_000]) {
    const result = await scoped(async function* (signal) {
      signal.throwIfAborted()
      const start = heapUsed()
      for (let i = 0; i < length; i++) yield right(i)
      return (heapUsed() - start) / (1024 * 1024)
    })
    assert.equal(result._tag, 'Right')
    console.log(length, 'yields,', result.value.toFixed(2), 'MiB retained')
  }
} else {
  await measure(
    'all-sync',
    async () => {
      let total = 0
      for (let i = 0; i < iterations; i++) {
        const result = all(inputs)
        if (result._tag === 'Right') total += result.value[31]!
      }
      return total
    },
    31,
  )
  await measure(
    'collect-batch-sync',
    async () => {
      let total = 0
      for (let i = 0; i < iterations; i++) total += collect(inputs).values[31]!
      return total
    },
    31,
  )
  for (const [label, batch] of [
    ['one-promise', mixed],
    ['four-promises', interleaved],
    ['all-promises', promised],
  ] as const) {
    await measure(
      label,
      async () => {
        let total = 0
        for (let i = 0; i < iterations; i++) {
          const result = await all(batch)
          if (result._tag === 'Right') total += result.value[31]!
        }
        return total
      },
      31,
    )
  }

  await measure(
    'async-left',
    async () => {
      let total = 0
      for (let i = 0; i < iterations; i++) {
        const result = await either(async function* () {
          const value = yield* right(i)
          if (value < 0) return yield* left('negative')
          return 1
        })
        if (result._tag === 'Right') total += result.value
      }
      return total
    },
    1,
  )

  await measure(
    'scoped-256-yields',
    async () => {
      let total = 0
      for (let n = 0; n < iterations / 256; n++) {
        const result = await scoped(async function* (signal) {
          let count = 0
          while (count < 256 && !signal.aborted) {
            yield right(count++)
          }
          return count
        })
        if (result._tag === 'Right') total += result.value
      }
      return total
    },
    1,
  )
}
