import { expect, it } from 'vitest'

import { left, right, Right } from './either.ts'
import {
  checkSchedules,
  compareSchedules,
  schedule,
  type Controls,
} from './testing.ts'

it('starts both programs from the generated value and keeps it for replay', async () => {
  const source = { n: 0 }
  const increment = async (_: Controls, input: typeof source) => ({
    value: ++input.n,
  })
  const verdict = await compareSchedules(
    increment,
    async (_, input) => ({ value: input.n }),
    {
      seed: 1,
      maxRuns: 1,
      generate: () => source,
    },
  )
  expect(verdict).toMatchObject({
    error: {
      _tag: 'Violation',
      input: { n: 0 },
      outcome: { value: 1 },
      error: { _tag: 'Changed:value', actual: { value: 0 } },
    },
  })
  expect(source.n).toBe(0)
  if (verdict._tag !== 'Left' || verdict.error._tag !== 'Violation') return
  source.n++
  for (let i = 0; i < 2; i++) {
    const run = await schedule(increment, { replay: verdict.error })
    expect(run).toMatchObject({ value: { outcome: { value: 1 } } })
    expect(verdict.error.input.n).toBe(0)
  }
})

it('isolates a destructive shrinker, a mutating check and each passing neighbor', async () => {
  const source = { ids: [1, 2, 3] }
  const verdict = await checkSchedules(
    async ({ choose }, input) => {
      const fail = await choose(true, false)
      return { fail, first: input.ids.shift() }
    },
    ({ fail, first }, _, input) => {
      expect(input.ids.shift()).toBe(first)
      return fail ? left('Busy') : right(undefined)
    },
    {
      seed: 1,
      maxRuns: 8,
      maxContrasts: 4,
      shrink: true,
      generate: () => source,
      *smaller(input) {
        if (input.ids.length > 1) {
          input.ids.pop()
          try {
            yield input
          } finally {
            input.ids.length = 0
          }
        }
      },
    },
  )
  expect(source.ids).toEqual([1, 2, 3])
  expect(verdict).toMatchObject({
    error: {
      _tag: 'Violation',
      original: { input: { ids: [1, 2, 3] } },
      input: { ids: [1] },
      outcome: { fail: true, first: 1 },
      contrast: {
        passing: { input: { ids: [1] }, outcome: { fail: false, first: 1 } },
      },
    },
  })
})

it('captures both records before another run or the caller rewrites the log', async () => {
  const events = ['start']
  const result = await compareSchedules(
    async () => ({ receipt: right(events), events }),
    async () => {
      events.push('debit')
      return { receipt: right(events), events }
    },
  )
  events.length = 0
  expect(result).toMatchObject({
    error: {
      _tag: 'Violation',
      outcome: { events: ['start'] },
      error: {
        _tag: 'Changed:receipt',
        actual: { events: ['start', 'debit'] },
      },
    },
  })
  if (result._tag !== 'Left' || result.error._tag !== 'Violation') return
  const { outcome } = result.error
  expect(outcome.receipt).toBeInstanceOf(Right)
  expect(outcome.receipt.value).toBe(outcome.events)
  expect([...outcome.receipt]).toEqual([])
})

it('captures a result before the next host turn', async () => {
  const result = await compareSchedules(
    async () => {
      const events = ['start']
      setImmediate(() => events.push('late'))
      return { events }
    },
    async () => ({ events: ['start'] }),
  )
  expect(result).toEqual(right({ runs: 1 }))
})

it('preserves cycles, map keys, sparse slots and dates within a single run', async () => {
  const item = { price: 7 }
  const slots = [item]
  slots.length = 2
  const links = new Map<object, object>()
  links.set(item, links)
  const source = {
    slots,
    item,
    links,
    tags: new Set([item]),
    time: new Date(42),
  }
  const verdict = await checkSchedules(
    async (_, input) => {
      expect(input.item).not.toBe(item)
      expect(input.slots[0]).toBe(input.item)
      expect(Object.hasOwn(input.slots, 1)).toBe(false)
      expect(input.links.get(input.item)).toBe(input.links)
      expect(input.tags.has(input.item)).toBe(true)
      input.item.price++
      input.time.setTime(0)
      return input.item.price
    },
    (price, _, input) => {
      expect(input.item.price).toBe(7)
      expect(input.time.getTime()).toBe(42)
      return right(price)
    },
    { seed: 1, maxRuns: 2, generate: () => source },
  )
  expect(verdict).toEqual(right({ runs: 2, seed: 1 }))
  expect(item.price).toBe(7)
})

it('preserves native errors inside an observed Left, including their causes', async () => {
  const cause = { reason: 'closed' }
  const error = new TypeError('offline', { cause })
  const verdict = await compareSchedules(
    async () => ({ result: left(error) }),
    async () => ({ result: right(1) }),
  )
  cause.reason = 'open'
  expect(verdict).toMatchObject({
    error: { _tag: 'Violation', error: { _tag: 'Changed:result' } },
  })
  if (verdict._tag !== 'Left' || verdict.error._tag !== 'Violation') return
  const saved = verdict.error.outcome.result.error
  expect(saved).toBeInstanceOf(TypeError)
  expect(saved.message).toBe('offline')
  expect(saved.cause).toEqual({ reason: 'closed' })
})

it('rejects unsupported inputs and observations without invoking their accessors', async () => {
  let reads = 0
  const source = {
    get n() {
      reads++
      return 0
    },
  }
  const rejected = { _tag: 'Left', error: { _tag: 'Rejected' } }
  expect(
    await schedule(async (_, input) => input, {
      replay: { input: source, replay: { decisions: [] } },
    }),
  ).toMatchObject(rejected)
  expect(
    await compareSchedules(
      async () => source,
      async () => ({ n: 0 }),
    ),
  ).toMatchObject(rejected)
  expect(
    await checkSchedules(
      async (_, input) => input,
      () => right(1),
      { seed: 1, generate: () => ({ run: () => 1 }) },
    ),
  ).toMatchObject(rejected)
  expect(
    await compareSchedules(
      async () => ({}),
      async () => ({ id: new URL('https://example.com') }),
    ),
  ).toMatchObject({
    error: { _tag: 'Violation', error: { _tag: 'Rejected' } },
  })
  expect(reads).toBe(0)
})

it('keeps descriptor flags, symbols and inherited names in all three input copies', async () => {
  const hidden = Symbol('audit')
  const ticket = { number: 7 }
  const source = Object.freeze({
    ['__proto__']: ticket,
    [hidden]: ticket,
    slots: Object.freeze([ticket]),
    receipt: right(ticket),
  })
  const copies = new Set<typeof ticket>([ticket])
  function inspect(input: typeof source) {
    expect(Object.getPrototypeOf(input)).toBe(Object.prototype)
    expect(Object.isFrozen(input)).toBe(true)
    expect(Object.isFrozen(input.slots)).toBe(true)
    expect(input['__proto__']).toBe(input[hidden])
    expect(input.slots[0]).toBe(input[hidden])
    expect(input.receipt.value).toBe(input[hidden])
    copies.add(input[hidden])
    return input[hidden].number++
  }

  const report = await checkSchedules(
    async (_, input) => inspect(input),
    (number, _, input) => left({ number, checked: inspect(input) }),
    { seed: 1, generate: () => source },
  )
  expect(report).toMatchObject({
    error: {
      _tag: 'Violation',
      error: { number: 7, checked: 7 },
    },
  })
  if (report._tag !== 'Left' || report.error._tag !== 'Violation') return
  expect(inspect(report.error.input)).toBe(7)
  expect(copies.size).toBe(4)
  expect(ticket.number).toBe(7)
})
