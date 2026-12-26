import * as fc from 'fast-check'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { expect, it } from 'vitest'

import { aborted, rejected, type Rejected, type ScopeSignal } from './async.ts'
import { scoped } from './combinators.ts'
import { compare } from './differential.test-helper.ts'
import { left, right } from './either.ts'
import { acquire } from './index.ts'
import { checkProperty } from './property.test-helper.ts'
import {
  checkSchedules,
  schedule,
  type Gate,
  type Controls,
  type Schedule,
} from './testing.ts'
import { assertTraceLifetimes } from './trace-invariants.test-helper.ts'

// Begin the race only once the final pull is pending and every worker owns its resource.
async function exerciseRace(
  gate: Gate,
  releaseFails: readonly boolean[],
  closeFails: boolean,
  reenterClose = false,
  nested = false,
  parent: Pick<Controls, 'signal' | 'abort'> = new AbortController(),
  premature = false,
) {
  const held = releaseFails.map(() => Promise.withResolvers<void>())
  const pulling = Promise.withResolvers<void>()
  const ready = Promise.all([
    pulling.promise,
    ...held.map(async (resource) => await resource.promise),
  ])
  const trace: string[] = []
  let reclose: (() => Promise<unknown>) | undefined
  let reclosed: Promise<unknown> | undefined
  let index = 0

  const source: AsyncIterable<number> = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          if (index < held.length) return { done: false, value: index++ }
          pulling.resolve()
          await ready
          await gate('pull failure')
          trace.push('pull failure')
          throw 'source'
        },
        async return() {
          await gate('start close')
          trace.push('start close')
          await gate('finish close')
          trace.push('finish close')
          if (closeFails) throw 'close'
          return { done: true, value: undefined }
        },
      }
    },
  }

  async function* work(id: number, worker: ScopeSignal) {
    yield* acquire(
      () => right(id),
      async () => {
        await gate(`start release ${id}`)
        trace.push(`start release ${id}`)
        await gate(`finish release ${id}`)
        trace.push(`finish release ${id}`)
        if (releaseFails[id]) throw `release ${id}`
      },
    )
    const stopped = Promise.withResolvers<void>()
    worker.addEventListener(
      'abort',
      () => {
        if (id === 0 && reenterClose) reclosed = reclose?.()
        stopped.resolve()
      },
      { once: true },
    )
    held[id]!.resolve()
    await stopped.promise
    return id
  }

  const outcome = scoped(parent.signal, async function* (signal) {
    const iterator = signal.forkEach(
      source,
      { concurrency: held.length + 1 },
      nested
        ? async (id, child) => scoped(child, (signal) => work(id, signal))
        : work,
    )
    reclose = async () => await iterator.return!()
    for await (const item of iterator) {
      yield* item.result
    }
    return 'done'
  }).then((result) => {
    trace.push('settled')
    return result
  })
  await ready
  await gate('parent abort')
  trace.push('parent abort')
  parent.abort('parent')
  // Test mutant: expose completion at cancellation while close is pending.
  if (
    premature &&
    trace.includes('pull failure') &&
    !trace.includes('finish close')
  )
    trace.push('settled')
  const result = await outcome
  if (reenterClose) {
    expect(reclosed).toBeDefined()
    await reclosed
  }
  return { result, trace }
}

type Plan = {
  releaseFails: boolean[]
  closeFails: boolean
  reenterClose: boolean
}
type Either = Awaited<ReturnType<typeof exerciseRace>>

function check({ releaseFails, closeFails }: Plan, { result, trace }: Either) {
  const sourceFirst =
    trace.indexOf('pull failure') < trace.indexOf('parent abort')
  const primary = sourceFirst ? rejected('source') : aborted('parent')
  const cleanup: Rejected[] = releaseFails.flatMap((fails, id) =>
    fails ? [rejected(`release ${id}`)] : [],
  )
  if (!sourceFirst) cleanup.push(rejected('source'))
  if (closeFails) cleanup.push(rejected('close'))
  const expected = cleanup.length
    ? {
        _tag: 'Suppressed',
        error: primary,
        suppressed: cleanup.map((cause) => ({ cause })),
      }
    : primary
  if (result._tag !== 'Left' || !isDeepStrictEqual(result.error, expected))
    return 'failure order'
  const completed = trace.slice(0, trace.indexOf('settled'))
  const cleanupEvents = [
    'start close',
    'finish close',
    ...releaseFails.flatMap((_, id) => [
      `start release ${id}`,
      `finish release ${id}`,
    ]),
  ]
  if (
    !isDeepStrictEqual(
      completed.filter((event) => cleanupEvents.includes(event)).sort(),
      cleanupEvents.sort(),
    )
  )
    return 'joined cleanup'
  return undefined
}

// Enumerate only enabled events: cancellation can release a worker while the pull is pending.
function* smallSchedules(prefix: string[] = []): Generator<string[]> {
  const pulled = prefix.includes('pull failure')
  const cancelled = prefix.includes('parent abort')
  const enabled = ['pull failure', 'parent abort']
  if (pulled || cancelled) enabled.push('start release 0')
  if (pulled) enabled.push('start close')
  if (prefix.includes('start release 0')) enabled.push('finish release 0')
  if (prefix.includes('start close')) enabled.push('finish close')
  if (prefix.length === 6) yield prefix
  for (const event of enabled) {
    if (!prefix.includes(event)) yield* smallSchedules([...prefix, event])
  }
}

it.each([false, true])(
  'joins cleanup in every one-worker schedule (nested scope: %s)',
  async (nested) => {
    const plan = { releaseFails: [true], closeFails: true, reenterClose: true }
    const actual: string[][] = []
    const report = await checkSchedules(
      async (c) => exerciseRace(c.gate, [true], true, true, nested, c),
      (outcome, { decisions }) => {
        actual.push(decisions.map((d) => d.selected.replace(/#1$/, '')))
        const failure = check(plan, outcome)
        return failure === undefined ? right(undefined) : left(failure)
      },
    )
    expect(report).toEqual(right({ runs: actual.length }))
    const byOrder = (a: string[], b: string[]) =>
      a.join().localeCompare(b.join())
    expect(actual.sort(byOrder)).toEqual([...smallSchedules()].sort(byOrder))
  },
)

function* smaller(plan: Plan) {
  if (plan.releaseFails.length > 1)
    yield { ...plan, releaseFails: plan.releaseFails.slice(0, -1) }
  for (const [i, fails] of plan.releaseFails.entries()) {
    if (fails) yield { ...plan, releaseFails: plan.releaseFails.with(i, false) }
  }
  if (plan.closeFails) yield { ...plan, closeFails: false }
  if (plan.reenterClose) yield { ...plan, reenterClose: false }
}

async function race(plan: Plan, c: Controls, premature = false) {
  return exerciseRace(
    c.gate,
    plan.releaseFails,
    plan.closeFails,
    plan.reenterClose,
    false,
    c,
    premature,
  )
}

const search = {
  seed: 42,
  maxRuns: 100,
  shrink: true,
  smaller,
  generate(random: () => number) {
    return {
      releaseFails: Array.from(
        { length: 2 + Math.floor(random() * 4) },
        () => random() < 0.5,
      ),
      closeFails: random() < 0.5,
      reenterClose: random() < 0.5,
    }
  },
}

// Keep the incident format used by the original worker regression.
type Incident<P> = Schedule & {
  seed: number
  trial: number
  plan: P
  invariant: string
}
async function findIncident(premature = false) {
  const result = await checkSchedules(
    async (c, plan) => race(plan, c, premature),
    (outcome, _, plan) => {
      const failure = check(plan, outcome)
      return failure === undefined ? right(undefined) : left(failure)
    },
    search,
  )
  if (result._tag === 'Right') return undefined
  const failure = result.error
  if (failure._tag !== 'Violation') throw new Error(JSON.stringify(failure))
  return {
    seed: search.seed,
    trial: failure.runs - 1,
    plan: failure.input,
    decisions: failure.replay.decisions,
    invariant: failure.error,
  }
}

it('explores seeded worker races and reports a minimized timeline on failure', async () => {
  const file = process.env['YEET_REPLAY']
  const incident: Incident<Plan> | undefined = file
    ? JSON.parse(await readFile(file, 'utf8'))
    : await findIncident()
  if (!incident) return
  const report = JSON.stringify(incident, null, 2)
  if (!file) {
    const dir = process.env['FUZZ_REPORT_DIR'] ?? 'fuzz-results'
    await mkdir(dir, { recursive: true })
    const runtime = Object.hasOwn(process.versions, 'bun') ? 'bun' : 'node'
    await writeFile(
      join(dir, `${runtime}-fork-each-schedule.json`),
      `${report}\n`,
    )
  }
  const run = async (c: Controls) => race(incident.plan, c)
  const plain = await schedule(run, { replay: incident })
  if (plain._tag === 'Left') throw new Error(JSON.stringify(plain.error))
  const replay = await schedule(run, { replay: incident, trace: true })
  if (replay._tag === 'Left') throw new Error(JSON.stringify(replay.error))
  const { timeline, outcome, snapshot } = replay.value
  expect(outcome, timeline).toEqual(plain.value.outcome)
  assertTraceLifetimes(snapshot!)
  const failure = check(incident.plan, outcome)
  if (file && !failure) {
    console.info(timeline)
    return
  }
  throw new Error(
    `${report}\nReplay: ${failure ?? 'passed on replay'}\n${timeline}`,
  )
})

async function savedRace() {
  const saved: Incident<Plan> = JSON.parse(
    await readFile(
      new URL('../fixtures/fork-each-schedule.json', import.meta.url),
      'utf8',
    ),
  )
  return saved
}

it('shrinks a premature settlement and replays its decisions with and without tracing', async () => {
  const mutant = async (plan: Plan, c: Controls) => race(plan, c, true)
  const incident = await findIncident(true)
  expect(incident).toMatchObject({
    invariant: 'joined cleanup',
    plan: { releaseFails: [false], closeFails: false, reenterClose: false },
  })
  const replay = await savedRace()
  expect(incident).toEqual(replay)
  expect(
    replay.decisions
      .filter((d) => d.selected !== d.enabled[0])
      .map((d) => d.selected),
  ).toEqual(['pull failure#1'])
  const plain = await schedule(async (c) => mutant(replay.plan, c), { replay })
  if (plain._tag === 'Left') throw new Error(JSON.stringify(plain.error))
  expect(check(replay.plan, plain.value.outcome)).toBe(replay.invariant)
  for (let i = 0; i < 100; i++) {
    const traced = await schedule(async (c) => mutant(replay.plan, c), {
      replay,
      trace: true,
    })
    if (traced._tag === 'Left') throw new Error(JSON.stringify(traced.error))
    expect(traced.value.outcome).toEqual(plain.value.outcome)
    assertTraceLifetimes(traced.value.snapshot!)
    expect(traced.value.timeline).toContain('choose parent abort#1')
    expect(traced.value.timeline).toContain('release start')
  }
  const fixed = await schedule(async (c) => race(replay.plan, c), { replay })
  if (fixed._tag === 'Left') throw new Error(JSON.stringify(fixed.error))
  expect(check(replay.plan, fixed.value.outcome)).toBeUndefined()
})

const scheduledTeardown = fc.property(
  fc.scheduler(),
  fc.array(fc.boolean(), { minLength: 2, maxLength: 5 }),
  fc.boolean(),
  fc.boolean(),
  async (scheduler, releaseFails, closeFails, reenterClose) => {
    const outcome = await scheduler.waitFor(
      exerciseRace(
        async (label) => await scheduler.schedule(Promise.resolve(), label),
        releaseFails,
        closeFails,
        reenterClose,
      ),
    )
    expect(
      check({ releaseFails, closeFails, reenterClose }, outcome),
      outcome.trace.join(', '),
    ).toBeUndefined()
  },
)

it('replays the minimized reentrant source-close race', async () => {
  await checkProperty('fork-each-regression', scheduledTeardown, {
    seed: -1573119101,
    path: '0:0:0',
  })
})

it('preserves primary and suppressed errors across scheduled worker and source teardown', async () => {
  await checkProperty('fork-each', scheduledTeardown)
})

it('finds premature settlement from observations alone and shrinks to the independent worker fixture', async () => {
  const report = await checkSchedules(
    async (c, plan) => race(plan, c),
    (outcome, replay, plan) =>
      compare(outcome, replay, (c) => race(plan, c, true)),
    { ...search, maxContrasts: 16 },
  )
  if (report._tag !== 'Left' || report.error._tag !== 'Violation')
    throw new Error('Expected the programs to disagree')
  const {
    input,
    original,
    error,
    outcome,
    replay,
    contrast,
    shrinkLimitReached,
  } = report.error
  expect(original!.input.releaseFails.length).toBeGreaterThan(1)
  expect(shrinkLimitReached).toBe(false)
  const saved = await savedRace()
  expect(input).toEqual(saved.plan)
  expect(replay.decisions).toEqual(saved.decisions)
  if (error._tag !== 'Changed:trace') throw new Error(JSON.stringify(error))
  expect(error.actual.result).toEqual(outcome.result)
  expect(error.index).toBe(2)
  expect(outcome.trace[2]).toBe('start close')
  expect(error.actual.trace[2]).toBe('settled')
  expect(contrast?.passing?.index).toBe(0)
  expect(
    await compare(outcome, replay, (c) => race(input, c, true), true),
  ).toEqual(left(error))
})
