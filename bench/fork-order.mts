import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { ScopeSignal } from '../src/index.ts'

import * as current from '../src/index.ts'

// Load a second source tree so each runner uses its own outcome classes,
// acquisitions and fork handles. Only compare plain exits and event logs.
const source = process.argv[2]
assert.ok(source, 'Pass the baseline src/index.ts')
const baseline = (await import(
  pathToFileURL(resolve(source)).href
)) as typeof current
assert.notEqual(baseline.scoped, current.scoped)

const routes = ['direct', 'delegate', 'unread', 'race'] as const
const paths = [
  'number',
  'refuse',
  'thenable',
  'release',
  'jam',
  'both',
] as const

async function run(
  { scoped, acquire, right, left }: typeof current,
  route: (typeof routes)[number],
  path: (typeof paths)[number],
  stop: number,
  delay: number,
) {
  const parent = new AbortController()
  let tick = 0
  let active = true
  const log: string[] = []
  const record = (event: string) => log.push(`${tick} ${event}`)

  function pulse() {
    if (!active) return
    if (++tick === stop) {
      record('cancel')
      parent.abort('stop')
    }
    if (tick < 128) queueMicrotask(pulse)
  }

  async function* printer() {
    yield* acquire(
      () => 1,
      () => {
        record('release')
      },
    )
    yield* acquire(() => 2, {
      release() {
        record('flush')
        return path === 'release' ? right(undefined) : left('jam')
      },
    })
    if (path === 'both') return yield* left('busy')
    return 1
  }

  function task(signal: ScopeSignal) {
    record('start')
    signal.addEventListener(
      'abort',
      () => {
        record('aborted')
      },
      { once: true },
    )
    if (path === 'number') return right(1)
    if (path === 'refuse') return left('busy')
    if (path === 'thenable')
      return right(
        // oxlint-disable-next-line unicorn/no-thenable -- count native assimilation
        Object.defineProperty({}, 'then', {
          get() {
            record('getter')
            return (resolve: (v: number) => void) => {
              record('then')
              resolve(1)
            }
          },
        }) as PromiseLike<number>,
      )
    return printer()
  }

  async function* read(s: ScopeSignal) {
    try {
      const n = yield* s.fork(task)
      record('read')
      return n
    } finally {
      record('finally')
    }
  }

  function launch(signal: AbortSignal) {
    switch (route) {
      case 'direct':
        return scoped(signal, (s) => s.fork(task))
      case 'delegate':
        return scoped(signal, read)
      case 'unread':
        return scoped(signal, async (s) => {
          void s.fork(task)
          for (let i = 0; i < delay; i++) await Promise.resolve()
          record('leave')
          return right(2)
        })
      case 'race':
        return scoped(signal, (s) =>
          s.forkRace([
            read,
            async () => {
              for (let i = 0; i < delay; i++) await Promise.resolve()
              record('sibling')
              return right(3)
            },
          ]),
        )
    }
  }

  queueMicrotask(pulse)
  try {
    const result = await launch(parent.signal)
    assert.ok(tick < 128, 'Probe exceeded its bound')
    return { tick, log, exit: result.toJSON() }
  } finally {
    active = false
  }
}

let comparisons = 0
for (const route of routes) {
  for (const path of paths) {
    const limit = route === 'race' ? 28 : route === 'unread' ? 16 : 0
    for (let delay = 0; delay <= limit; delay++) {
      // Zero lets the operation finish without cancellation.
      for (let stop = 0; stop <= 32; stop++) {
        const expected = await run(baseline, route, path, stop, delay)
        const actual = await run(current, route, path, stop, delay)
        assert.deepEqual(
          { route, path, stop, delay, ...actual },
          { route, path, stop, delay, ...expected },
        )
        comparisons++
      }
    }
  }
}
console.log(comparisons, 'fork exits, tick counts and event logs agreed')
