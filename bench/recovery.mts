import assert from 'node:assert/strict'

import type { Either } from '../src/either.ts'

import { cleanupBenchFixtures, importBenchPair } from './bench-fixture.ts'

const moduleName = new URL('../src/index.ts', import.meta.url).href
// A local alias hides a binding. A block-bodied arrow keeps the handler
// call while allowing the producer and generator to lower independently.
function fixture(hidden?: 'issueCredit' | 'recover' | 'handler') {
  const recover = hidden === 'recover' ? 'alias' : 'recover'
  const credit = hidden === 'issueCredit' ? 'alias' : 'issueCredit'
  return `
  import { recover, either, ensure, left, right } from ${JSON.stringify(moduleName)}
  function issueCredit(books, ticket) {
    const { id, cents } = ticket
    const prior = books.bank.get(id)
    if (prior !== undefined) return left({ _tag: 'AlreadyPaid', id, cents: prior })
    books.bank.set(id, cents)
    books.statement.push(ticket)
    return right(ticket)
  }
  ${hidden && hidden !== 'handler' ? `const alias = ${hidden}` : ''}
  function reconcile(books, ticket) {
    return ${recover}(${credit}(books, ticket), {
      AlreadyPaid: prior => ${hidden === 'handler' ? '{ return' : ''} either(function* () {
        yield* ensure(prior.cents === ticket.cents, () => ({
          _tag: 'DisputedFare', id: prior.id, paid: prior.cents, due: ticket.cents
        }))
        return ticket
      })${hidden === 'handler' ? ' }' : ''}
    })
  }
  const tickets = [{ id: 1, cents: 100 }, { id: 1, cents: 101 }, { id: 2, cents: 120 }]
  const books = { bank: new Map([[1, 100]]), statement: [] }
  export function run(index) {
    if (index === 2) {
      books.bank.delete(2)
      books.statement.length = 0
    }
    return reconcile(books, tickets[index])
  }
`
}

type Fixture = { run: (index: number) => Either<unknown, { cents: number }> }
const iterations = 60_000
function sample(run: Fixture['run']) {
  let total = 0
  const start = performance.now()
  for (let i = 0; i < iterations; i++) {
    const result = run(i % 3)
    total += result._tag === 'Right' ? result.value.cents : -1
  }
  const elapsed = performance.now() - start
  assert.equal(total, (iterations / 3) * 219)
  return (elapsed * 1e6) / iterations
}

try {
  const { runtime, lowered } = await importBenchPair<Fixture>(
    fixture(),
    'ferry',
  )
  const generator = await importBenchPair<Fixture>(
    fixture('recover'),
    'generator',
  )
  const dispatch = await importBenchPair<Fixture>(
    fixture('issueCredit'),
    'dispatch',
  )
  const producer = await importBenchPair<Fixture>(
    fixture('handler'),
    'producer',
  )
  const cases = {
    runtime,
    generator: generator.lowered,
    dispatch: dispatch.lowered,
    producer: producer.lowered,
    fused: lowered,
  }
  for (const [name, { run }] of Object.entries(cases)) {
    for (const i of [0, 1, 2]) assert.deepEqual(run(i), runtime.run(i))
    for (let i = 0; i < 4; i++) sample(run)
    const samples = Array.from({ length: 15 }, () => sample(run))
    console.log(name, samples.sort((a, b) => a - b)[7], 'ns/credit')
  }
} finally {
  await cleanupBenchFixtures()
}
