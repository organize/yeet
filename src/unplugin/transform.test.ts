import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { checkProperty } from '../property.test-helper.ts'
import { transformYeet, type YeetBailout } from './transform.ts'

const YEET_SOURCE = new URL('../index.ts', import.meta.url).href
const STREAM_SOURCE = new URL('../stream.ts', import.meta.url).href

type RunnableModule = {
  run: (...args: unknown[]) => unknown
}

function moduleUrl(code: string): string {
  return `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
}

async function importCode(code: string): Promise<RunnableModule> {
  return (await import(moduleUrl(code))) as RunnableModule
}

async function runBoth(
  body: string,
  args: unknown[] = [],
): Promise<{
  runtime: unknown
  optimized: unknown
  code: string
}> {
  const source = `
    import {
      either,
      capture,
      validate,
      collect,
      firstOf,
      left,
      right,
    } from ${JSON.stringify(YEET_SOURCE)}

    ${body}
  `
  const transformed = transformYeet(source, 'fixture.ts', {
    experimentalAsync: true,
    moduleNames: [YEET_SOURCE],
    streamModuleNames: [STREAM_SOURCE],
  })

  expect(transformed).not.toBeNull()
  if (transformed === null) throw new Error('Expected transform to optimize')

  const runtimeModule = await importCode(source)
  const optimizedModule = await importCode(transformed.code)

  return {
    runtime: await runtimeModule.run(...args),
    optimized: await optimizedModule.run(...args),
    code: transformed.code,
  }
}

function simplifyEither(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value

  if (Array.isArray(value)) return value.map(simplifyEither)

  if (!('_tag' in value)) return value
  const either = value as {
    readonly _tag: unknown
    readonly value?: unknown
    readonly error?: unknown
  }

  if (either._tag === 'Right') {
    return { _tag: 'Right', value: simplify(either.value) }
  }

  if (either._tag !== 'Left') return value
  const error = either.error
  if (
    error !== null &&
    typeof error === 'object' &&
    '_tag' in error &&
    error._tag === 'Rejected'
  ) {
    const cause = (error as { readonly cause?: unknown }).cause
    return {
      _tag: 'Left',
      error: {
        _tag: 'Rejected',
        message: cause instanceof Error ? cause.message : String(cause),
      },
    }
  }

  return { _tag: 'Left', error: simplify(error) }
}

function simplify(value: unknown): unknown {
  const either = simplifyEither(value)
  if (either === null || typeof either !== 'object') return either
  if (Array.isArray(either)) return either.map(simplify)
  if ('_tag' in either) return either

  return Object.fromEntries(
    Object.entries(either).map(([key, item]) => [key, simplify(item)]),
  )
}

describe('yeet unplugin transform', () => {
  it('unwinds generated ledgers in the same order across early exits', async () => {
    // Shrink the number of open ledgers, then the writes and exit at each
    // level. Keep the rendered program in the assertion for easy replay.
    const ledger = fc.record({
      writes: fc.array(fc.integer({ min: -2, max: 2 }), { maxLength: 3 }),
      exit: fc.constantFrom('continue', 'reject', 'return'),
      afterChild: fc.boolean(),
    })
    await checkProperty(
      'optimizer-ledgers',
      fc.property(
        fc.boolean(),
        fc.array(ledger, { minLength: 1, maxLength: 5 }),
        async (deferred, ledgers) => {
          const block = ledgers.reduceRight(
            (child, { writes, exit, afterChild }, depth) => {
              const stop =
                exit === 'continue'
                  ? ''
                  : exit === 'reject'
                    ? `if (balance <= 0) { yield* left({ _tag: 'Overdrawn', depth: ${depth} }) }`
                    : 'if (balance >= 0) return balance'
              const entries = writes
                .map(
                  (amount) => `
              events.push('write:${depth}:${amount}')
              { const delta = yield* right(${amount}); balance += delta }
            `,
                )
                .join('\n')
              return `
              events.push('open:${depth}')
              try {
                ${entries}
                ${afterChild ? child : stop}
                ${afterChild ? stop : child}
                events.push('commit:${depth}')
              } finally {
                ${deferred ? 'await Promise.resolve()' : ''}
                events.push('close:${depth}')
              }
            `
            },
            '',
          )
          const body = `
            export async function run() {
              const events = ['start']
              const result = await either(${deferred ? 'async ' : ''}function* () {
                let balance = yield* right(0)
                ${block}
                return balance
              })
              return { result, events }
            }
          `
          const { runtime, optimized, code } = await runBoth(body)
          expect(code, body).not.toContain('function*')
          expect(optimized, body).toStrictEqual(runtime)
        },
      ),
    )
  })

  it('joins fresh Rights without awaiting payloads or changing argument evaluation', async () => {
    const { runtime, optimized, code } = await runBoth(`
      import {all as join, right as ok} from ${JSON.stringify(YEET_SOURCE)}
      export async function run() {
        const events = []
        const note = x => (events.push(x), x)
        const pending = Promise.resolve(7)
        const held = left('held')
        const result = join([ok(note(1)), right(await note(2)), ok(pending), ok(held)])
        try {
          join([right(note(3)), ok((() => { throw 'stop' })()), right(note(4))])
        } catch (reason) { events.push(reason) }
        return [events, result.value[2] === pending, result.value[3] === held]
      }
    `)
    expect(code).not.toContain('join(')
    expect(optimized).toEqual([[1, 2, 3, 'stop'], true, true])
    expect(optimized).toStrictEqual(runtime)
  })

  it('keeps joins with possible failures, unknown inputs or shadowed constructors', () => {
    for (const entries of [
      'ok(1), left(2)',
      'ok(1), input',
      'ok(1), ...input',
      'ok(...input)',
      'ok(1), , ok(2)',
      'right(1)',
    ]) {
      expect(
        transformYeet(
          `
        import {all, right as ok, left} from 'yeet'
        export function run(input, right) { return all([${entries}]) }
      `,
          'join.js',
        ),
      ).toBeNull()
    }
  })

  it('dispatches static tags with the runtime getter order and failure boundary', async () => {
    const source = `
      import { recover as handle, right } from ${JSON.stringify(YEET_SOURCE)}
      export function run(mode) {
        const events = []
        const note = key => {
          events.push(key)
          if (mode === key) throw key
        }
        let reads = 0
        const failure = new Proxy(function () {}, {
          has(_, key) { note('has'); return mode !== 'absent' },
          get(_, key) { note('tag'); return mode === 'miss' ? 'Other' : 'Missing' }
        })
        const input = {
          get _tag() { note('branch'); return mode === 'right' ? 'Right' : 'Left' },
          get error() { note('read' + ++reads); return reads === 1 ? failure : 42 }
        }
        function lookup() {
          return handle((note('produce'), input), {
            Missing: value => {
              note('handle')
              return mode === 'null' ? null : right(value)
            },
            'Other': () => right('other')
          })
        }
        try {
          const result = lookup()
          return { events, result: result === input ? 'same' : result }
        } catch (escaped) { return { events, escaped } }
      }
    `
    const transformed = transformYeet(source, 'dispatch.js', {
      moduleNames: [YEET_SOURCE],
    })
    expect(transformed?.optimized).toBe(1)
    expect(transformed?.code).not.toContain('handle(')
    const runtime = await importCode(source)
    const lowered = await importCode(transformed!.code)
    for (const mode of [
      'ok',
      'right',
      'absent',
      'miss',
      'null',
      'produce',
      'branch',
      'read1',
      'read2',
      'has',
      'tag',
      'handle',
    ]) {
      expect(lowered.run(mode), mode).toEqual(runtime.run(mode))
      if (mode === 'branch')
        expect(runtime.run(mode)).toMatchObject({
          result: {
            _tag: 'Left',
            error: { _tag: 'Rejected', cause: 'branch' },
          },
        })
    }
  })

  it('leaves observable handler maps, shadowed names and reserved keys alone', () => {
    for (const map of [
      'handlers',
      '{ Missing: handler }',
      '{ ...handlers }',
      '{ Missing() { return this } }',
      '{ get Missing() { return handler } }',
      '{ [key]: () => value }',
      '{ Missing: () => a, Missing: () => b }',
      ...['__proto__', 'Aborted', 'Suppressed', 'Rejected'].map(
        (k) => `{${k}: () => value}`,
      ),
    ]) {
      expect(
        transformYeet(
          `
        import { recover } from '@big-time/yeet/flow'
        function run(input) { return recover(input, ${map}) }
        function local(recover) { return recover(input, { Missing: () => value }) }
      `,
          'dispatch.js',
        ),
        map,
      ).toBeNull()
    }
  })

  it('preserves identity and performs at most one recovery in expression position', async () => {
    const { runtime, optimized, code } = await runBoth(`
      import { recover } from ${JSON.stringify(YEET_SOURCE)}
      export function run() {
        const next = left({_tag:'Denied'})
        const inputs = [right(1), left(null), left(42), left({_tag:'Rejected'}),
          left({_tag:'Suppressed'}), left({_tag:'Aborted'}), left({_tag:'toString'}),
          left({_tag:'Missing'}), next]
        return inputs.map(input => {
          const result = recover(input, {
            Missing: () => next,
            Denied: () => right('denied')
          })
          return [result === input, result === next, result]
        })
      }
    `)
    expect(code).not.toContain('recover(')
    expect(optimized).toEqual(runtime)
  })

  it('keeps producer effects outside the handler boundary and isolates both scopes', async () => {
    const body = `
      import { recover } from ${JSON.stringify(YEET_SOURCE)}
      function issue(book, ticket) {
        const prior = book.read(ticket)
        if (prior) return left({_tag:'Paid', prior, amount: ticket.amount})
        book.post(ticket)
        return right(ticket)
      }
      export function run(mode) {
        const trace = []
        const note = (key, value) => {
          trace.push(key)
          if (mode === key) throw key
          return value
        }
        const ticket = {get amount() {return note('amount', 20)}}
        const prior = 'caller'
        const book = {read: () => note('read',mode !== 'new' && mode !== 'post'), post: () => note('post')}
        function refund() {
          return recover(issue(note('book',book), note('ticket',ticket)), {
            Paid: e => note('handle', mode === 'empty' ? undefined : right([prior,e.amount]))
          })
        }
        try {
          const outcome = refund()
          return { trace, outcome: outcome.value === ticket ? 'ticket' : outcome }
        } catch (escaped) { return { trace, escaped } }
      }
    `
    for (const mode of [
      'book',
      'ticket',
      'read',
      'amount',
      'post',
      'handle',
      'empty',
      'new',
      'duplicate',
    ]) {
      const { runtime, optimized, code } = await runBoth(body, [mode])
      expect(code).not.toContain('issue(note')
      expect(optimized, mode).toEqual(runtime)
    }
  })

  it('retains the producer call when its frame or bindings matter', async () => {
    for (const expression of [
      'arguments[0]',
      'this',
      'rate',
      '(() => x)()',
      'x++',
      'eval("x")',
    ]) {
      const { runtime, optimized, code } = await runBoth(`
        import { recover } from ${JSON.stringify(YEET_SOURCE)}
        const rate = 1
        function issue(x) {
          const n = ${expression}
          if (x) return left({_tag:'Paid', n})
          return right(x)
        }
        export function run() {
          const rate = 2
          return recover(issue(10), {Paid: e => right(e.n)})
        }
      `)
      expect(code).toContain('issue(10)')
      expect(code).not.toContain('recover(')
      expect(optimized).toEqual(runtime)
    }
  })

  it('requires an unambiguous producer, tag and constructor before inlining', () => {
    for (const [declaration, failure] of [
      ['function issue(x = 1)', "left({_tag:'Paid'})"],
      ['export function issue(x)', "left({_tag:'Paid'})"],
      ['function issue(x)', "left({_tag:'Paid', ...x})"],
      ['function issue(x)', "left({_tag:'Paid', _tag:'Other'})"],
      ['function issue(x)', 'left({_tag:x.tag})'],
      ['function issue(x)', "left({_tag:'Other'})"],
      ['function issue(x)', "custom({_tag:'Paid'})"],
    ]) {
      const result = transformYeet(
        `
        import { recover, left, right } from '@big-time/yeet/flow'
        ${declaration} {
          if (x) return ${failure}
          return right(x)
        }
        function run() { return recover(issue(10), {Paid: e => right(e)}) }
      `,
        'bail.js',
      )
      expect(result?.code).toContain('issue(10)')
    }
  })

  it('emits one handler per recovery even when any input may be pending', async () => {
    const depth = 6
    let body = 'right(note("finished"))'
    for (let i = depth - 1; i >= 0; i--)
      body = `recover(input(${i}), { Missing: _handler => ${body} })`
    const source = `
      import {recover, left, right} from ${JSON.stringify(YEET_SOURCE)}
      export async function run(mask) {
        const events = []
        const note = x => (events.push(x), x)
        const input = index => {
          const refusal = left({_tag:'Missing', index:note(index)})
          return mask & (1 << index) ? Promise.resolve(refusal) : refusal
        }
        const result = await (${body})
        return {result, events}
      }
    `
    const transformed = transformYeet(source, 'nested.js', {
      moduleNames: [YEET_SOURCE],
    })
    expect(transformed?.optimized).toBe(depth)
    expect(transformed?.code.match(/finished/g)).toHaveLength(1)
    const runtime = await importCode(source)
    const compiled = await importCode(transformed!.code)
    for (let mask = 0; mask < 2 ** depth; mask++) {
      expect(await compiled.run(mask)).toStrictEqual(await runtime.run(mask))
    }
  })

  it('fuzzes lexical capture, getter order, nested recovery and failed teardown', async () => {
    await checkProperty(
      'recovery-boundaries',
      fc.property(
        fc.constantFrom('prior', '_error', '_value', '_handler', '_yeetLeft'),
        fc.record({
          paid: fc.boolean(),
          same: fc.boolean(),
          jam: fc.boolean(),
          stop: fc.constantFrom(
            'none',
            'read',
            'post',
            'amount',
            'due',
            'refuse',
            'tag',
            'repair',
          ),
        }),
        async (name, scenario) => {
          const body = `
          import {recover, ensure, acquire, scoped} from ${JSON.stringify(YEET_SOURCE)}
          function issue(book, ticket) {
            const prior = book.read()
            if (prior) return left({_tag:'Paid', amount:prior.amount})
            book.post(ticket)
            return right(ticket)
          }
          function settle(book, ticket, note) {
            const prior = 'outer'
            return recover(issue(book, ticket), {
              Paid: ${name} => either(function* () {
                yield* ensure(${name}.amount === ticket.due, () => note('refuse', 'wrong'))
                return recover(left({ get _tag() { return note('tag', 'Held') } }), {
                  Held: () => right(note('repair', [prior, ${name}.amount]))
                })
              })
            })
          }
          export async function run(mode) {
            const events = []
            const note = (key, value) => {
              events.push(key)
              if (key === mode.stop) throw key
              return value
            }
            const ticket = {get due() {return note('due', mode.same ? 7 : 8)}}
            const book = {
              read: () => note('read', mode.paid && {get amount() {return note('amount', 7)}}),
              post: () => note('post')
            }
            const result = await scoped(async function* () {
              yield* acquire(() => book, {release() {
                events.push('close')
                return mode.jam ? left('Jam') : right(undefined)
              }})
              const receipt = yield* settle(book, ticket, note)
              return receipt === ticket ? 'posted' : receipt
            })
            return {result,events}
          }
        `
          const { code, runtime, optimized } = await runBoth(body, [scenario])
          expect(
            code.split('function settle')[1]?.split('export async')[0],
          ).not.toMatch(/issue\(|ensure\(|function\*/)
          expect(optimized).toStrictEqual(runtime)
        },
      ),
    )
  })

  it('replays ferry credits, duplicates and disputed fares against the interpreter', async () => {
    const source = `
      import { either, ensure, left, right, recover } from ${JSON.stringify(YEET_SOURCE)}
      function issueCredit(books, ticket) {
        const {id, cents} = ticket
        const prior = books.bank.get(id)
        if (prior !== undefined) return left({_tag:'AlreadyPaid', id, cents:prior})
        books.bank.set(id, cents)
        books.statement.push(ticket)
        return right(ticket)
      }
      function reconcile(books, ticket) {
        return recover(issueCredit(books, ticket), {
          AlreadyPaid: prior => either(function* () {
            yield* ensure(prior.cents === ticket.cents, () => ({
              _tag:'DisputedFare', id:prior.id, paid:prior.cents, due:ticket.cents
            }))
            return ticket
          })
        })
      }
      export function run(tickets) {
        const books = { bank:new Map(), statement:[] }
        const results = tickets.map(ticket => {
          const result = reconcile(books, ticket)
          return [result.value === ticket, result]
        })
        return [books.statement, results]
      }
    `
    const lowered = transformYeet(source, 'ferry.js', {
      moduleNames: [YEET_SOURCE],
    })
    expect(lowered?.optimized).toBe(2)
    expect(lowered?.code.split('function reconcile')[1]).not.toContain(
      'issueCredit(',
    )
    const branch = lowered?.code
      .split('function reconcile')[1]
      ?.split('export function')[0]
    expect(branch).not.toMatch(/switch |=>|function\*/)
    expect(branch?.match(/catch \(/g)).toHaveLength(1)
    expect(lowered?.code).not.toMatch(/\b(?:recover|either|ensure)\(/)
    const runtime = await importCode(source)
    const optimized = await importCode(lowered!.code)
    await checkProperty(
      'recovery-ferry',
      fc.property(
        fc.array(
          fc.record({
            id: fc.integer({ min: 0, max: 3 }),
            cents: fc.integer({ min: 0, max: 5 }),
          }),
          { maxLength: 40 },
        ),
        async (tickets) => {
          expect(optimized.run(tickets)).toEqual(runtime.run(tickets))
        },
      ),
    )
  })

  it('shares a defect boundary across guards and keeps the receipt alive through teardown', async () => {
    const source = `
      import {recover, ensure as requireFare, either as flow, acquire, scoped} from ${JSON.stringify(YEET_SOURCE)}
      function issue(book) {
        const paid = book.read()
        if (paid) return left({_tag:'Paid', paid})
        book.write()
        return right(0)
      }
      function reconcile(book, note, receipt) {
        return recover(issue(book), {
          Paid: prior => flow(function* () {
            yield* requireFare(note('first', prior.paid), () => note('refusal', 'no'))
            yield* requireFare(note('second', true), () => note('dispute', 'wrong'))
            return note('receipt', receipt)
          })
        })
      }
      export async function run() {
        const cases = []
        for (const mode of ['new', 'read', 'first', 'second', 'refusal', 'dispute', 'receipt', 'live', 'plain']) {
          const events = []
          function note(key, value) {
            events.push(key)
            if (mode === key) throw key
            if (key === 'first' && mode === 'refusal' || key === 'second' && mode === 'dispute') return false
            return value
          }
          const book = {read: () => note('read', mode !== 'new'), write: () => note('write')}
          const receipt = mode === 'live' ? left('held') : null
          const exit = await scoped(async function* () {
            yield* acquire(() => book, () => { events.push('close') })
            const result = reconcile(book, note, receipt)
            events.push(result === receipt ? 'same' : result._tag)
            return yield* result
          })
          cases.push({events, exit})
        }
        return cases
      }
    `
    const { runtime, optimized, code } = await runBoth(source)
    expect(
      code.split('function reconcile')[1]?.split('export async')[0],
    ).not.toMatch(/=>|function\*|requireFare\(|flow\(/)
    expect(optimized).toStrictEqual(runtime)
  })

  it('keeps the call frame for shadowed guards, generator arguments and local catches', async () => {
    for (const body of [
      'yield* ensure(false, () => arguments.length)',
      'try { yield* ensure(fail(), () => 1) } catch { return 2 }',
      'yield* ensure(false, () => 3)',
    ]) {
      const shadow = body.endsWith('3)')
      const { runtime, optimized, code } = await runBoth(`
        import {recover, ensure} from ${JSON.stringify(YEET_SOURCE)}
        function issue() {
          if (true) return left({_tag:'Paid'})
          return right(1)
        }
        function fail() { throw 'oops' }
        export function run() {
          ${shadow ? 'const ensure = () => right(4)' : ''}
          return recover(issue(), {Paid: e => either(function* () {
            ${body}
            return 5
          })})
        }
      `)
      expect(code).toContain('e =>')
      expect(optimized).toStrictEqual(runtime)
    }
  })

  it('skips lazy dispatch for imported recovery and awaited scope results', async () => {
    const body = `
      import {recover as handle, deadline, retry, scoped} from ${JSON.stringify(YEET_SOURCE)}
      export async function run(mode){
        const trace=[]
        const outcome=await either(async function*(){
          const n=yield* await handle(left({_tag:'Missing'}),{
            Missing:()=>{trace.push('recover');return right(Promise.resolve(2))}
          })
          const x=yield* await scoped(async function*(){return n+1})
          const y=yield* await retry(async function*(){
            trace.push('try')
            return trace.length===2?left({_tag:'Busy'}):x+1
          },{attempts:2,on:['Busy']})
          return yield* await deadline({ms:mode==='expired'?0:60000},async function*(){
            trace.push('deadline')
            return y+1
          })
        })
        return {outcome,trace}
      }
    `
    for (const mode of ['expired', 'ok']) {
      const { runtime, optimized, code } = await runBoth(body, [mode])
      expect(code).not.toContain('Attempt')
      expect(code).not.toContain('either(')
      expect(simplify(optimized)).toEqual(simplify(runtime))
      expect(simplify(optimized)).toEqual(
        mode === 'expired'
          ? {
              outcome: { _tag: 'Left', error: { _tag: 'Timeout', ms: 0 } },
              trace: ['recover', 'try', 'try'],
            }
          : {
              outcome: { _tag: 'Right', value: 5 },
              trace: ['recover', 'try', 'try', 'deadline'],
            },
      )
    }
  })

  it('still delegates a lazy step returned by a shadowing recover function', async () => {
    const { runtime, optimized, code } = await runBoth(`
      import {attempt, recover} from ${JSON.stringify(YEET_SOURCE)}
      export async function run(){
        const recover=()=>attempt(()=>7)
        return either(async function*(){
          return yield* recover()
        })
      }
    `)
    expect(code).toContain('Attempt')
    expect(simplify(optimized)).toEqual(simplify(runtime))
    expect(simplify(optimized)).toEqual({ _tag: 'Right', value: 7 })
  })

  it('keeps uncaught defects and the accumulated prefix in every lowered runner', async () => {
    const expected = { _tag: 'Rejected', cause: 'fault' }
    for (const [runner, step] of [
      ['either', 'yield* right(1)'],
      ['validate', 'yield* check(left("earlier"))'],
      ['firstOf', 'yield left("earlier")'],
      ['collect', 'yield right(1); yield left("earlier")'],
    ] as const) {
      const params = runner === 'validate' ? 'check' : ''
      const { runtime, optimized, code } = await runBoth(`
        export function run(){
          return ${runner}(function* (${params}) {
            ${step}
            throw 'fault'
          })
        }`)
      expect(code).not.toContain('function*')
      const errors = ['earlier', expected]
      const outcome =
        runner === 'collect'
          ? {
              failures: errors.map((error) => ({ _tag: 'Left', error })),
              values: [1],
            }
          : {
              _tag: 'Left',
              error:
                runner === 'either'
                  ? expected
                  : {
                      _tag:
                        runner === 'validate' ? 'ChecksFailed' : 'AllFailed',
                      errors,
                    },
            }
      expect(runtime).toMatchObject(outcome)
      expect(optimized).toMatchObject(outcome)
    }
  })

  it('preserves outcomes and effect order across generated generator bodies', async () => {
    const statement = fc.constantFrom(
      '{ const n = yield* right(mark(1)); total += n }',
      'if (total % 2) { yield* left(mark(2)) }',
      'if (total > 1) return mark(3)',
      'try { const n = yield* right(mark(4)); total += n } finally { mark(5) }',
      'if (total % 3 === 0) throw mark(6)',
    )
    await checkProperty(
      'optimizer',
      fc.property(
        fc.boolean(),
        fc.array(statement, { maxLength: 10 }),
        async (asyncMode, statements) => {
          const body = `
          export async function run() {
            const trace = []
            const mark = n => { trace.push(n); return n }
            const result = await either(${asyncMode ? 'async ' : ''}function* () {
                let total = yield* right(${asyncMode ? 'Promise.resolve(mark(0))' : 'mark(0)'})
                ${statements.join('\n')}
                return total
              })
            return { result, trace }
          }`
          const { runtime, optimized, code } = await runBoth(body)
          expect(code).not.toContain('function*')
          expect(simplify(optimized)).toEqual(simplify(runtime))
        },
      ),
    )
  })

  it('evaluates an unbraced return expression exactly once on the selected branch', async () => {
    for (const signature of [
      'either(function*',
      'either(async function*',
      'validate(function*',
      'firstOf(function*',
      'collect(function*',
    ]) {
      const body = `
        export async function run(taken) {
          let calls = 0
          function next() { return { call: ++calls } }
          const result = await ${signature} () {
            if (taken) return next()
            return 0
          })
          return { calls, result }
        }`
      for (const taken of [true, false]) {
        const { runtime, optimized } = await runBoth(body, [taken])
        expect(runtime).toMatchObject({ calls: Number(taken) })
        expect(simplify(optimized)).toEqual(simplify(runtime))
      }
    }
  })

  it('settles async generator return values before classifying Left and Right', async () => {
    const body = `
      export function run(mode) {
        return either(async function* () {
          try {
            if (mode === 'reject') return Promise.reject('failed')
            if (mode === 'left') return Promise.resolve(left('domain'))
            return { then(resolve) { resolve(42) } }
          } catch (cause) {
            return 'caught:' + cause
          }
        })
      }`
    for (const [mode, expected] of [
      ['reject', { _tag: 'Right', value: 'caught:failed' }],
      ['left', { _tag: 'Left', error: 'domain' }],
      ['success', { _tag: 'Right', value: 42 }],
    ]) {
      const { runtime, optimized } = await runBoth(body, [mode])
      expect(simplifyEither(runtime)).toEqual(expected)
      expect(simplifyEither(optimized)).toEqual(expected)
    }
  })

  it('runs extracted helpers across module and wrapper boundaries', async () => {
    const source = moduleUrl(`
      import { left } from ${JSON.stringify(YEET_SOURCE)}
      export function* read(events) {
        try {
          events.push('open')
          return yield* left('missing')
        } finally { events.push('close') }
      }
    `)
    for (const call of [
      'read(events)',
      'alias(events)',
      'wrap()',
      'api.read(events)',
      'injected(events)',
    ]) {
      const { runtime, optimized, code } = await runBoth(`
        import { read } from ${JSON.stringify(source)}
        export function run(injected = read) {
          const events = []
          const alias = read
          const api = { read }
          const wrap = () => read(events)
          const result = either(function* () {
            yield* ${call}
            events.push('unreachable')
          })
          return either(function* () { return yield* right([result.error,events]) }).value
        }`)
      expect(code).toContain(`yield* ${call}`)
      expect(runtime).toEqual(['missing', ['open', 'close']])
      expect(optimized).toEqual(runtime)
    }
  })

  it('keeps the original refusal when a local catch resumes during close', async () => {
    const { runtime, optimized, code } = await runBoth(`
      export function run(){
        const result = either(function*(){
          try {
            try { return yield* left('primary') }
            finally { throw 'jam' }
          } catch { return 42 }
        })
        return either(function*(){return yield* right(result.error)}).value
      }`)
    expect(code).toContain('yield* left(')
    expect(runtime).toBe('primary')
    expect(optimized).toBe(runtime)
  })

  it('preserves a refusal when the first close throws or rejects', async () => {
    for (const [prefix, body] of [
      ['', "try { return yield* left('primary') } finally { throw 'jam' }"],
      [
        '',
        "using h = { [Symbol.dispose]() { throw 'jam' } }; return yield* left('primary')",
      ],
      [
        'async',
        "await using h = { async [Symbol.asyncDispose]() { throw 'jam' } }; return yield* left('primary')",
      ],
    ] as const) {
      const { runtime, optimized, code } = await runBoth(`
        export function run() {
          return either(${prefix} function* () { ${body} })
        }`)
      expect(code).not.toContain('function*')
      expect(runtime).toMatchObject({
        _tag: 'Left',
        error: {
          _tag: 'Rejected',
          cause: {
            _tag: 'Suppressed',
            error: 'primary',
            suppressed: [{ cause: { _tag: 'Rejected', cause: 'jam' } }],
          },
        },
      })
      expect(optimized).toEqual(runtime)
    }
  })

  it('retains iterator delegation to an injected choice function', async () => {
    const testing = new URL('../testing.ts', import.meta.url).href
    const { runtime, optimized, code } = await runBoth(`
      import { checkSchedules } from ${JSON.stringify(testing)}
      export async function run() {
        const answers = []
        const report = await checkSchedules(
          async ({ choose }) => await either(async function* () {
            const n = yield* choose(right(Promise.resolve(41)), left('busy'))
            return n + 1
          }),
          (answer, path) => {
            answers.push([answer.toJSON(), path.decisions.length])
            return right(undefined)
          },
        )
        return [report.value.runs, answers]
      }`)
    expect(code).toContain('yield* choose(')
    expect(runtime).toEqual([
      2,
      [
        [{ _tag: 'Right', value: 42 }, 1],
        [{ _tag: 'Left', error: 'busy' }, 1],
      ],
    ])
    expect(optimized).toEqual(runtime)
  })

  it('unwraps promised payloads at async delegation sites, including discarded steps', async () => {
    const body = `
      import { ensure } from ${JSON.stringify(YEET_SOURCE)}
      function lookup() { return right(Promise.resolve(2)) }
      export function run(fail) {
        return either(async function* () {
          try {
            if (fail) { yield* right(Promise.reject('failed')) }
            const a = yield* right(Promise.resolve(1))
            const b = yield* lookup()
            const c = yield* ensure(Promise.resolve(3), item => item != null, () => 'missing')
            return a + b + c
          } catch (cause) { return cause }
        })
      }`
    for (const fail of [true, false]) {
      const { runtime, optimized } = await runBoth(body, [fail])
      expect(simplifyEither(runtime)).toEqual({
        _tag: 'Right',
        value: fail ? 'failed' : 6,
      })
      expect(simplifyEither(optimized)).toEqual(simplifyEither(runtime))
    }
  })

  it('keeps generated undefined values independent of user bindings', async () => {
    const body = `
      export function run(undefined) {
        return [
          either(function* () {}),
          validate(function* (check) { yield* check(left('bad')) }),
          firstOf(function* () {}),
        ]
      }`
    const { runtime, optimized } = await runBoth(body, [123])
    expect(simplify(optimized)).toEqual(simplify(runtime))
  })

  it('preserves nested cleanup when a delegated finalizer suspends', async () => {
    const { runtime, optimized } = await runBoth(`
      export function run() {
        const events = []
        function* child() {
          try { return yield* left('primary') }
          finally {
            try { yield right(1) }
            finally { events.push('inner') }
          }
        }
        const result = either(function* () {
          try { yield* child(); events.push('unreachable') }
          finally { events.push('outer') }
        })
        return either(function* () { return yield* right([result.error, events]) }).value
      }`)
    expect(runtime).toEqual(['primary', ['inner', 'outer']])
    expect(optimized).toEqual(runtime)
  })

  it('retains generator frames observed by closures and overriding finalizers', () => {
    for (const expression of [
      'either(function* (ctx) { return () => ctx.signal })',
      'validate(function* (check) { return function () { return check } })',
      'collect(function* () { return () => this })',
      'either(function* () { return () => new.target })',
      'firstOf(function* () { return () => arguments.length })',
      'either(function* (ctx) { ctx = other; return ctx() })',
      "either(function* () { try { yield* left('primary') } finally { return 7 } })",
      "firstOf(function* () { try { yield right(1) } finally { yield left('cleanup') } })",
    ]) {
      const source = `import { either, collect, validate, firstOf, left, right } from 'yeet'; ${expression}`
      expect(transformYeet(source, 'fixture.js'), expression).toBeNull()
    }
  })

  it('parses TS angle-bracket assertions and JSX according to the filename', () => {
    const prelude =
      "import { either } from 'yeet'; export default either(function* () { return "
    expect(
      transformYeet(`${prelude}<number>42 })`, 'example.ts')?.optimized,
    ).toBe(1)
    expect(
      transformYeet(`${prelude}<span /> })`, 'example.tsx')?.optimized,
    ).toBe(1)
  })

  it('lowers const stream aliases with a reviver and retains per-record recovery', async () => {
    const body = `
      import { ndjson as records } from ${JSON.stringify(STREAM_SOURCE)}
      export function run() {
        const feed = records(new TextEncoder().encode('0.5\\n9007199254740993'), {
          reviver(key, value, context) { return BigInt(context.source) }
        })
        const alias = feed
        return either(async function* () {
          for await (const record of alias) {
            if (record._tag === 'Left') continue
            const id = yield* record
            return id
          }
        })
      }`
    const { runtime, optimized, code } = await runBoth(body)
    expect(simplifyEither(runtime)).toEqual({
      _tag: 'Right',
      value: 9007199254740993n,
    })
    expect(simplifyEither(optimized)).toEqual(simplifyEither(runtime))
    expect(code).not.toContain('yield*')
  })

  it('lowers an inline generator imported through the yeet binding', () => {
    const source = `
      import { either as e, right } from '@big-time/yeet'

      export const result = e(function* () {
        const value = yield* right(41)
        return value + 1
      })
    `

    const transformed = transformYeet(source, 'fixture.ts')

    expect(transformed?.optimized).toBe(1)
    expect(transformed?.code.replaceAll('@big-time/yeet', '<yeet>'))
      .toMatchInlineSnapshot(`
        "import { right as _yeetRight, left as _yeetLeft } from "<yeet>";
        import { either as e, right } from '<yeet>';
        export const result = (() => {
          try {
            const _yeetValue = 41;
            const value = _yeetValue;
            return _yeetRight(value + 1);
          } catch (_cause) {
            return _yeetLeft({
              _tag: "Rejected",
              cause: _cause
            });
          }
        })();"
      `)
  })

  it('leaves unrelated or shadowed either calls alone', () => {
    expect(
      transformYeet(
        `
          import { either } from 'not-yeet'
          either(function* () {})
        `,
        'fixture.ts',
      ),
    ).toBeNull()

    expect(
      transformYeet(
        `
          import { either as yeetEither } from '@big-time/yeet'
          export function run(either) {
            return either(function* () {})
          }
        `,
        'fixture.ts',
      ),
    ).toBeNull()
  })

  it('explains skipped calls even when the entire file stays on the runtime', () => {
    const events: YeetBailout[] = []
    const result = transformYeet(
      `import { either as run, collect, firstOf, recover, validate } from '@big-time/yeet'
  run(function* () { return 1 + (yield* read()) })
run(function* () { return yield* saved })
run(function* () { return this.value })
run(function* () { try { yield* read() } finally { return 1 } })
collect(function* () { yield* read() })
validate(function* (check) { return check })
recover(result, handlers)
function shadow(run) { run(other) }
collect([read()])
collect(batch)
firstOf(batch.values())
firstOf([read()])`,
      'claims.ts',
      { onBailout: (event) => events.push(event) },
    )
    expect(result).toBeNull()
    expect(events[0]).toMatchObject({
      id: 'claims.ts',
      line: 2,
      column: 3,
      combinator: 'either',
      message: expect.stringContaining('initializer'),
    })
    expect(events.map((e) => e.reason)).toEqual([
      'position',
      'operand',
      'frame',
      'finally',
      'statement',
      'check',
      'handlers',
    ])
  })

  it('keeps output and counters stable when the diagnostic sink fails', () => {
    const code = `import { either } from '@big-time/yeet/flow'
either(saved)
either(function* () { return 1 })`
    const original = transformYeet(code, 'mixed.ts')
    expect(original).toMatchObject({ optimized: 1, bailed: 1 })
    let calls = 0
    const observed = transformYeet(code, 'mixed.ts', {
      onBailout() {
        calls++
        throw new Error('offline')
      },
    })
    expect(calls).toBe(1)
    expect(observed).toEqual(original)
  })

  it('bails on shapes that would make the optimization load-bearing', () => {
    const cases = [
      `
        import { either, right } from '@big-time/yeet'
        either(new AbortController().signal, async function* () {
          yield* await Promise.resolve(right(1))
        })
      `,
      `
        import { either } from '@big-time/yeet'
        either(function* (unused) {
          const escaped = unused
          return escaped
        })
      `,
      `
        import { either, right } from '@big-time/yeet'
        either(function* () {
          return true && (yield* right(1))
        })
      `,
      `
        import { either, right } from '@big-time/yeet'
        either(function* () {
          return f(before(), yield* right(1), after())
        })
      `,
      `
        import { either, right } from '@big-time/yeet'
        either(function* (unused, signal) {
          const value = yield* right(signal)
          return value
        })
      `,
      `
        import { either, right } from '@big-time/yeet'
        either(function* () {
          while (yield* right(false)) {}
        })
      `,
      `
        import { either, right } from '@big-time/yeet'
        let value = right(1)
        either(function* () {
          return yield* value
        })
      `,
      `
        import { either } from '@big-time/yeet'
        import { ndjson } from 'not-yeet-stream'
        either(async function* () {
          for await (const next of ndjson()) {
            const value = yield* next
            return value
          }
        })
      `,
      `
        import { validate, right } from '@big-time/yeet'
        validate(function* (check) {
          const escaped = check
          return escaped(right(1))
        })
      `,
    ]

    for (const source of cases) {
      expect(transformYeet(source, 'fixture.ts')).toBeNull()
    }
  })

  it('keeps generated helpers on the sequential entry', () => {
    const source = `
      import { either, left, ensure } from '@big-time/yeet/flow'
      export const run = n => either(function* () {
        yield* ensure(n >= 0, () => 'negative')
        if (!n) return left('zero')
        return n
      })
    `
    const transformed = transformYeet(source, 'fixture.ts')
    expect(transformed?.optimized).toBe(1)
    expect(transformed?.code).toContain('@big-time/yeet/flow')
    expect(transformed?.code).not.toMatch(/['"]@big-time\/yeet['"]/)
  })

  it('recognizes trusted hydration from the result entry', () => {
    const source = `
      import { either } from '@big-time/yeet'
      import { fromJSON as hydrate } from '@big-time/yeet/result'
      export const run = envelope => either(function* () {
        return yield* hydrate(envelope)
      })
    `
    expect(transformYeet(source, 'fixture.ts')?.optimized).toBe(1)
  })

  it('fuses result constructors imported from the package subpath', () => {
    const source = `
      import { either } from '@big-time/yeet'
      import { right as ok, left as fail } from '@big-time/yeet/result'
      export const run = value => either(function* () {
        if (!value) { yield* fail('missing') }
        return yield* ok(value)
      })
    `
    const transformed = transformYeet(source, 'fixture.ts')
    expect(transformed?.optimized).toBe(1)
    expect(transformed?.code).not.toContain('ok(value)')
    expect(transformed?.code).toContain("fail('missing')")
  })

  it('fuses yeet primitives consumed directly by yield*', async () => {
    const body = `
      import { ensure } from ${JSON.stringify(YEET_SOURCE)}

      export function run(input) {
        const events = []
        const errors = {
          missing() {
            events.push(this === undefined ? 'missing:unbound' : 'missing:bound')
            return 'Missing'
          },
        }

        const result = either(function* () {
          const raw = yield* right(input.value)
          yield* ensure(
            input.allowed,
            (events.push('callback:evaluated'), errors.missing),
          )
          const value = yield* ensure(
            raw, x => x != null,
            (
              events.push('null:callback:evaluated'),
              () => {
                events.push('null:invoked')
                return 'Null'
              }
            ),
          )
          try {
            if (input.stop) {
              yield* left('Stopped')
            }
          } finally {
            events.push('finally')
          }
          return { value }
        })

        return { result, events }
      }
    `

    for (const input of [
      { value: 'ok', allowed: true, stop: false },
      { value: 'ok', allowed: false, stop: false },
      { value: null, allowed: true, stop: false },
      { value: 'ok', allowed: true, stop: true },
    ]) {
      const { runtime, optimized, code } = await runBoth(body, [input])
      expect(simplify(optimized)).toEqual(simplify(runtime))
      expect(code).not.toContain('yield*')
      expect(code).not.toMatch(/\bensure\(/)
    }
  })

  it('does not fuse shadowed primitive names', () => {
    const source = `
      import { either, right as yeetRight } from '@big-time/yeet'

      function right(value) {
        return yeetRight(value + 1)
      }

      export const result = either(function* () {
        return yield* right(1)
      })
    `

    const transformed = transformYeet(source, 'fixture.ts')

    expect(transformed?.optimized).toBe(1)
    expect(transformed?.code).toContain('right(1)')
    expect(transformed?.code).toContain('_tag === "Left"')
  })

  it('fuses aliased yeet primitive imports by binding', () => {
    const source = `
      import {
        either,
        right as succeed,
        ensure as guard,
        ensure as present,
      } from '@big-time/yeet'

      export const result = either(function* () {
        const initial = yield* succeed(41)
        yield* guard(initial > 0, () => 'Invalid')
        const value = yield* present(initial, x => x != null, () => 'Missing')
        return yield* succeed(value + 1)
      })
    `

    const transformed = transformYeet(source, 'fixture.ts')

    expect(transformed?.optimized).toBe(1)
    expect(transformed?.code).not.toMatch(/\b(?:guard|present)\(/)
  })

  it('lowers immutable Either aliases but not mutable bindings', async () => {
    const body = `
      function lookup(ok) {
        return ok ? right(41) : left('Missing')
      }

      async function lookupAsync(ok) {
        return lookup(ok)
      }

      export async function run(ok) {
        const syncResult = lookup(ok)
        const asyncResult = await lookupAsync(ok)
        const pendingResult = lookupAsync(ok)

        return either(async function* () {
          const first = yield* syncResult
          const second = yield* asyncResult
          const third = yield* await pendingResult
          return first + second + third
        })
      }
    `

    const success = await runBoth(body, [true])
    const failure = await runBoth(body, [false])

    expect(simplify(success.optimized)).toEqual(simplify(success.runtime))
    expect(simplify(failure.optimized)).toEqual(simplify(failure.runtime))
    expect(success.code).not.toContain('function*')
  })

  it('keeps scoped context destructuring on the runtime path', () => {
    for (const parameter of ['{ signal }', '{ signal: owner }']) {
      const source = `
        import { either, right } from '@big-time/yeet'
        either(async function* (${parameter}) {
          return yield* right(signal)
        })
      `

      expect(transformYeet(source, 'fixture.ts')).toBeNull()
    }
  })

  it('keeps a validation callback reassigned through a TypeScript assertion', () => {
    const reasons: string[] = []
    const result = transformYeet(
      `
      import {validate} from '@big-time/yeet'
      validate(function* (check) {
        (check as any) = replace
        return yield* check(input)
      })
    `,
      'check.ts',
      {
        onBailout(event) {
          reasons.push(event.reason)
        },
      },
    )
    expect(result).toBeNull()
    expect(reasons).toEqual(['frame'])
  })

  it('retains delegation to an enclosing scope from a nested sequential flow', () => {
    for (const step of [
      'signal.acquire(open, close)',
      'signal.spawn(load)',
      '(signal.acquire as typeof signal.acquire)(open, close)',
      '(signal.spawn!)(load)',
      '(signal.spawn satisfies Start)(load)',
      '(<Acquire>signal.acquire)(open, close)',
      '(signal.acquire<number>)(open, close)',
      'signal["acquire"](open, close)',
      'spawn(load)',
      'start(load)',
      'getResource(open, close)',
    ]) {
      const source = `
        import { either, scoped } from '@big-time/yeet'
        scoped(async function* (signal) {
          const { spawn, acquire: getResource } = signal
          const start = signal.spawn
          return yield* await either(async function* () {
            const pending = ${step}
            return yield* pending
          })
        })
      `
      const reasons: string[] = []
      expect(
        transformYeet(source, 'fixture.ts', {
          experimentalAsync: true,
          onBailout(event) {
            reasons.push(event.reason)
          },
        })?.code,
        step,
      ).toContain('yield* pending')
      expect(reasons, step).toEqual(['operand'])
    }
  })

  it('simplifies only statically primitive final returns', () => {
    const source = `
      import { either, right } from '@big-time/yeet'

      export const primitive = either(function* () {
        const value = yield* right(41)
        return value + 1
      })

      export const structural = either(function* () {
        return { value: 42 }
      })
    `

    const transformed = transformYeet(source, 'fixture.ts')

    expect(transformed?.optimized).toBe(2)
    expect(transformed?.code).toContain('_yeetRight(value + 1)')
    expect(transformed?.code).toMatch(/_yeetIsEither\d*\(_yeetReturn\d*\)/)
  })

  it('matches runtime behavior for sync success, Left, and return left()', async () => {
    const body = `
      function getUser(id) {
        if (id === '1') return right({ id, active: true })
        if (id === 'inactive') return right({ id, active: false })
        return left('MissingUser')
      }

      function getOrders(id) {
        return right(['order-for-' + id])
      }

      export function run(id) {
        return either(function* () {
          const user = yield* getUser(id)
          if (!user.active) return left('Inactive')
          const orders = yield* getOrders(user.id)
          return { user, orders }
        })
      }
    `

    const success = await runBoth(body, ['1'])
    expect(simplify(success.optimized)).toEqual(simplify(success.runtime))

    const missing = await runBoth(body, ['nope'])
    expect(simplify(missing.optimized)).toEqual(simplify(missing.runtime))

    const raised = await runBoth(body, ['inactive'])
    expect(simplify(raised.optimized)).toEqual(simplify(raised.runtime))
  })

  it('matches runtime behavior when finally and using unwind on Left', async () => {
    const body = `
      function fail() {
        return left('Nope')
      }

      export function run() {
        const events = []
        const result = either(function* () {
          try {
            using _ = {
              [Symbol.dispose]() {
                events.push('dispose')
              },
            }

            const value = yield* fail()
            return value
          } finally {
            events.push('finally')
          }
        })

        return { result, events }
      }
    `

    const { runtime, optimized } = await runBoth(body)

    expect(simplify(optimized)).toEqual(simplify(runtime))
    expect(simplify(optimized)).toEqual({
      result: { _tag: 'Left', error: 'Nope' },
      events: ['dispose', 'finally'],
    })
  })

  it('preserves async attempt outcomes, identity, effects and cancellation at resumption', async () => {
    const operation = fc.record({
      form: fc.constantFrom('direct', 'alias', 'saved', 'wrapped'),
      work: fc.constantFrom(
        'sync',
        'promise',
        'thenable',
        'throw',
        'reject',
        'miss',
        'payload',
      ),
      eager: fc.boolean(),
      broken: fc.boolean(),
    })
    const property = fc.property(
      fc.array(operation, { minLength: 1, maxLength: 4 }),
      fc.integer({ min: 0, max: 10 }),
      async (steps, delay) => {
        const statements = steps
          .map(({ form, work, eager, broken }, i) => {
            const fn =
              form === 'wrapped'
                ? 'wrap'
                : form === 'alias'
                  ? 'alias'
                  : 'attempt'
            const invoke = `work('${work}',${i})`
            const argument =
              eager && work !== 'throw'
                ? `Promise.resolve(${invoke})`
                : `()=>${invoke}`
            const call = `${fn}(${argument}, mapper(${broken}))`
            return `{
            ${form === 'saved' ? `const saved = ${call}` : ''}
            const value=yield* ${form === 'saved' ? 'saved' : call}
            events.push(['resume',${i},value===payload?'payload':value,signal.aborted])
          }`
          })
          .join('\n')
        const { runtime, optimized, code } = await runBoth(
          `
          import {attempt, attempt as alias} from ${JSON.stringify(YEET_SOURCE)}
          const wrap = (fn,map) => attempt(fn,map)
          export async function run(delay) {
            const controller=new AbortController()
            const signal=controller.signal
            const events=[]
            const miss=left({_tag:'Missing'})
            const payload=Promise.resolve(99)
            function work(mode,i){
              events.push(['work',i])
              switch(mode){
                case 'sync':return i
                case 'promise':return Promise.resolve(right(i))
                case 'thenable':return {get then(){events.push('then');return resolve=>resolve(i)}}
                case 'throw':throw 'throw'
                case 'reject':return Promise.reject('reject')
                case 'miss':return miss
                case 'payload':return right(payload)
              }
            }
            function mapper(broken){
              events.push('mapper')
              return cause=>{events.push(['map',cause]);if(broken) throw 'mapper';return {_tag:'Offline',cause}}
            }
            const pending=either(async function*(){
              try {
                ${statements}
                return signal.aborted ? left({_tag:'Stopped'}) : right(1)
              } finally {events.push('closed')}
            })
            function cancel(){ if(delay-- > 0) queueMicrotask(cancel); else controller.abort() }
            queueMicrotask(cancel)
            const outcome=await pending
            return {outcome,events,same:outcome===miss}
          }
        `,
          [delay],
        )
        expect(code).not.toContain('function*')
        expect(optimized).toEqual(runtime)
      },
    )
    await checkProperty('async-attempt-regression', property, {
      seed: 42,
      path: '14:2:4:4:5:5:5:0:3:3:4:2',
    })
    await checkProperty('async-attempt', property)
  }, 30000)

  it('keeps async generators on the runtime by default, even in mixed files', async () => {
    const events: YeetBailout[] = []
    const body = `
      import {attempt} from ${JSON.stringify(YEET_SOURCE)}
      export async function run(promise) {
        const c = new AbortController()
        const pending = either(async function* () {
          const n = yield* attempt(() => promise ? Promise.resolve(1) : 1)
          return c.signal.aborted ? left({_tag:'Stopped'}) : right(n)
        })
        queueMicrotask(() => c.abort())
        return pending
      }`
    const source = `import {either,left,right} from ${JSON.stringify(YEET_SOURCE)}
      either(function* () { return 1 })
      ${body}`
    const mixed = transformYeet(source, 'mixed.ts', {
      moduleNames: [YEET_SOURCE],
      onBailout: (event) => events.push(event),
    })
    expect(mixed).toMatchObject({ optimized: 1, bailed: 1 })
    expect(events.map((e) => e.reason)).toEqual(['scheduling'])
    const normal = await importCode(mixed!.code)
    for (const promise of [true, false]) {
      const { runtime, optimized } = await runBoth(body, [promise])
      expect(runtime).toMatchObject({
        _tag: 'Left',
        error: { _tag: 'Stopped' },
      })
      expect(await normal.run(promise)).toEqual(runtime)
      expect(optimized).toEqual(runtime)
    }
  })

  it('keeps cleanup, retries and timeouts on directly awaited scopes', async () => {
    const source = `
      import {acquire, scoped, retry, deadline, left, right} from ${JSON.stringify(YEET_SOURCE)}
      export async function run(){
        const events = []
        let attempts = 0
        async function* body(s){
          const id = yield* acquire(() => right(++attempts), n => { events.push(n) })
          if(id < 3) return yield* left({_tag:'Busy'})
          return id
        }
        const first = await scoped(body)
        const next = await retry(body,{attempts:2,on:{Busy:()=>0}})
        const last = await deadline({ms:0},body)
        return [events,first,next,last]
      }
    `
    const transformed = transformYeet(source, 'scope.ts', {
      moduleNames: [YEET_SOURCE],
    })
    expect(transformed?.code.match(/\._observe/g)).toHaveLength(3)
    const runtime = await importCode(source)
    const built = await importCode(transformed!.code)
    const results = await built.run()
    expect(results).toEqual(await runtime.run())
    expect(results).toMatchObject([
      [1, 2, 3],
      { error: { _tag: 'Busy' } },
      { value: 3 },
      { error: { _tag: 'Timeout' } },
    ])
  })

  it('preserves recovery after child cleanup across optimized owners', async () => {
    const { runtime, optimized, code } = await runBoth(`
      import {acquire, spawn, scoped, recover, resource} from ${JSON.stringify(YEET_SOURCE)}
      export async function run() {
        const events = []
        async function* read(s) {
          const child = s.fork(async function* (c) {
            yield* acquire(() => 1, async () => { events.push('close') })
            return yield* left({_tag:'Missing'})
          })
          return yield* recover(child.join(), {Missing: () => {
            events.push('recover')
            return right('guest')
          }})
        }
        const direct = await scoped(read)
        const spawned = await scoped(async function* (s) {
          const job = yield* spawn(read)
          return yield* job.join()
        })
        const opened = await scoped(async function* (s) {
          return yield* resource(read)
        })
        return [events, direct, spawned, opened]
      }
    `)
    expect(code.match(/scoped\._observe/g)).toHaveLength(3)
    const guest = { _tag: 'Right', value: 'guest' }
    expect(runtime).toMatchObject([
      ['close', 'recover', 'close', 'recover', 'close', 'recover'],
      guest,
      guest,
      guest,
    ])
    expect(optimized).toEqual(runtime)
  })

  it('skips the promise prototype only for immediate schema consumers', async () => {
    const schema = new URL('../schema.ts', import.meta.url).href
    const source = `
      import {parse as read} from ${JSON.stringify(schema)}
      import {either} from ${JSON.stringify(YEET_SOURCE)}
      export async function run(value){
        let calls = 0
        const validator={'~standard':{validate(x){
          calls++
          return x > 0 ? {value:x} : {issues:[]}
        }}}
        const saved=read(validator,value)
        const seen=await read(validator,value)
        const used=await either(async function*(){
          const n=yield* read(validator,value)
          return n+1
        })
        async function shadow(read){return await read(5)}
        return [calls,typeof saved[Symbol.asyncIterator],seen,used,await shadow(x=>x)]
      }
    `
    const runtime = await importCode(source)
    for (const experimentalAsync of [false, true]) {
      const transformed = transformYeet(source, 'read.ts', {
        schemaModuleNames: [schema],
        moduleNames: [YEET_SOURCE],
        experimentalAsync,
      })
      expect(transformed?.code.match(/read\._observe/g)).toHaveLength(1)
      expect(transformed?.code).not.toContain('._async(')
      const built = await importCode(transformed!.code)
      for (const value of [0, 42])
        expect(await built.run(value)).toEqual(await runtime.run(value))
    }
    expect(
      transformYeet(
        "import {parse} from '@big-time/yeet/schema'; const job=parse(s,x); await job",
        'saved.ts',
      ),
    ).toBeNull()
    expect(
      transformYeet(
        "import {parse} from 'another/schema'; await parse(s,x)",
        'foreign.ts',
      ),
    ).toBeNull()
  })

  it('keeps lowered async flows delegable by optimized and unoptimized callers', async () => {
    const source = `
      import {either, left, right, capture} from ${JSON.stringify(YEET_SOURCE)}
      function load(ok){
        return either(async function*(){
          const n = yield* capture(Promise.resolve(42))
          if(!ok) { return yield* left('missing') }
          return n
        })
      }
      export async function run(ok){
        const job=load(ok)
        const outer=either(async function*(){const n=yield* job;return n+1})
        const [inner,result]=await Promise.all([job,outer])
        return [Promise.resolve(outer)===outer,typeof outer[Symbol.asyncIterator],inner===result,result]
      }
    `
    const built = transformYeet(source, 'delegation.ts', {
      moduleNames: [YEET_SOURCE],
      experimentalAsync: true,
    })
    expect(built?.optimized).toBe(2)
    const plain = await importCode(source)
    const optimized = await importCode(built!.code)
    for (const ok of [true, false]) {
      const expected = await plain.run(ok)
      expect(await optimized.run(ok)).toEqual(expected)
    }
  })

  it('matches cancellation at async unwinding, disposal and settlement with and without lowering', async () => {
    for (const step of [
      'yield* parse(schema, null)',
      'const saved = parse(schema, 42); const value = yield* saved; if (value === 42) mark()',
      "yield* left('missing')",
      "yield* attempt(() => left('missing'))",
      'yield* right(1); return 1',
      'return 1',
      'return await Promise.resolve(1)',
      'return Promise.resolve(right(3))',
      'return { then(resolve) { mark(); resolve(3) } }',
      'return Promise.reject("oops")',
      'return',
      '',
      "throw new Error('test')",
      "const miss = left('missing'); yield* miss",
      "const saved = attempt(()=>left('missing')); yield* saved",
      "yield* ensure(false, () => 'no')",
      "yield* ensure(true, () => 'no'); mark(); return 2",
      "yield* ensure(null, item => item != null, () => 'empty')",
      'yield* right({ then(resolve) { mark(); resolve(3) } }); mark()',
      'try { yield* right(Promise.reject(42)) } catch { mark() }',
      "await using lease = {async [Symbol.asyncDispose](){mark(); await 1; mark()}}; yield* left('bad')",
      'using lease = {[Symbol.dispose](){mark()}}; return 42',
    ]) {
      const source = `
        import {attempt,either,left,right,ensure} from ${JSON.stringify(YEET_SOURCE)}
        import {parse} from ${JSON.stringify(new URL('../schema.ts', import.meta.url).href)}
        const schema={'~standard': {validate: value=>value ? {value} : {issues:[]}}}
        either(function* () { return 1 })
        export async function run(delay) {
          const controller = new AbortController()
          function cancel() {
            if (delay-- > 0) queueMicrotask(cancel)
            else controller.abort()
          }
          queueMicrotask(cancel)
          const marks=[]
          const mark=()=>marks.push(controller.signal.aborted)
          const result = await either(async function* () {
            try { ${step} }
            finally { mark(); await 1; mark() }
          })
          return [result._tag, marks, controller.signal.aborted]
        }
      `
      const mixed = transformYeet(source, 'unwind.ts', {
        moduleNames: [YEET_SOURCE],
      })
      expect(mixed).toMatchObject({ optimized: 2, bailed: 1 })
      const runtime = await importCode(source)
      const lowered = transformYeet(source, 'unwind.ts', {
        schemaModuleNames: [new URL('../schema.ts', import.meta.url).href],
        moduleNames: [YEET_SOURCE],
        experimentalAsync: true,
      })
      expect(lowered, `${step}`).toMatchObject({ optimized: 2, bailed: 0 })
      for (const fixture of [mixed, lowered]) {
        const built = await importCode(fixture!.code)
        for (let delay = 0; delay < 16; delay++) {
          expect(await built.run(delay), `${step} at ${delay}`).toEqual(
            await runtime.run(delay),
          )
        }
      }
    }
  })

  it('delegates direct attempts, preserving argument order, catch boundaries and finally', async () => {
    const body = `
      import { attempt as tryRead } from ${JSON.stringify(YEET_SOURCE)}
      export async function run(mode) {
        const events = []
        function read() {
          events.push('work')
          if (mode === 'throw') throw 'sync'
          if (mode === 'reject') return Promise.reject('async')
          return 7
        }
        function mapper() {
          events.push('mapper')
          if (mode === 'create') throw 'creating'
          return cause => {
            events.push('map')
            if (mode === 'broken') throw 'mapping'
            return { _tag: 'ReadFailed', cause }
          }
        }
        const result = await either(async function* () {
          try {
            yield* tryRead(() => events.push('start'))
            const value = yield* tryRead(
              (events.push('thunk'), mode === 'broken' ? () => { throw 'source' } : read),
              mapper()
            )
            return value
          } catch (error) {
            return { escaped: error }
          } finally {
            events.push('close')
          }
        })
        return { result, events }
      }
    `
    for (const mode of ['success', 'throw', 'reject', 'create', 'broken']) {
      const { runtime, optimized, code } = await runBoth(body, [mode])
      expect(simplify(optimized)).toEqual(simplify(runtime))
      expect(code).toContain('.step()')
      expect(code).not.toContain('.run()')
    }
  })

  it('preserves default rejection and aliased attempt thunks without rewriting shadowed bindings', async () => {
    const body = `
      import { attempt, attempt as fail } from ${JSON.stringify(YEET_SOURCE)}
      export async function run(mode) {
        return either(async function* () {
          {
            const fail = async () => right(9)
            const item = yield* await fail(() => 4)
            if (item !== 9) throw 'shadowed'
          }
          yield* attempt(() => {
            if (mode === 'attempt') throw 'direct'
          })
          const value = yield* fail(async () => {
            if (mode === 'alias') throw 'async'
            return 7
          })
          return value
        })
      }
    `
    for (const mode of ['success', 'attempt', 'alias']) {
      const { runtime, optimized, code } = await runBoth(body, [mode])
      expect(simplifyEither(optimized)).toEqual(simplifyEither(runtime))
      expect(code).toContain('.step()')
    }
  })

  it('delegates a root attempt in a /flow generator', () => {
    const result = transformYeet(
      `
      import { either, left } from '@big-time/yeet/flow'
      import { attempt as read } from '@big-time/yeet'
      export const job = either(async function* () {
        const value = yield* read(load)
        if (!value) return left('missing')
        return value
      })
    `,
      'job.ts',
      { experimentalAsync: true },
    )
    expect(result?.optimized).toBe(1)
    expect(result?.code).toContain('read(load).step()')
    expect(result?.code).toContain('catch')
  })

  it('preserves predicate evaluation order, narrowing and callback defects', async () => {
    const body = `
      import { ensure } from ${JSON.stringify(YEET_SOURCE)}
      export function run(mode) {
        const events = []
        const mark = (name, value) => (events.push(name), value)
        const result = either(function* () {
          const value = yield* ensure(
            mark('input', 42),
            mark('guard', n => {
              events.push(n)
              if (mode === 'predicate') throw 'guard'
              return mode === 'pass'
            }),
            mark('factory', n => {
              events.push(-n)
              if (mode === 'factory') throw 'factory'
              return 'invalid'
            })
          )
          return value + 1
        })
        return { result, events }
      }
    `
    for (const mode of ['pass', 'fail', 'predicate', 'factory']) {
      const { runtime, optimized, code } = await runBoth(body, [mode])
      expect(code).not.toContain('ensure(')
      expect(optimized).toEqual(runtime)
    }
  })

  it('lowers eager promises without calling them or remapping domain failures', async () => {
    const body = `
      import { attempt } from ${JSON.stringify(YEET_SOURCE)}
      export async function run(mode) {
        const events = []
        const miss = left('missing')
        const pending = mode === 'reject' ? Promise.reject('offline')
          : Promise.resolve(mode === 'miss' ? miss : right(20))
        const result = await either(async function* () {
          const n = yield* attempt(pending, cause => {
            events.push(cause)
            return 'mapped'
          })
          const saved = attempt(Promise.resolve(right(22)))
          const m = yield* saved
          return n + m
        })
        return { result, events, same: result === miss }
      }
    `
    for (const mode of ['reject', 'miss', 'success']) {
      const { runtime, optimized, code } = await runBoth(body, [mode])
      expect(code).not.toContain('function*')
      expect(optimized).toEqual(runtime)
    }
  })

  it('unwraps returned outcomes once in direct, discarded and indirect attempts', async () => {
    const body = `
      import { attempt } from ${JSON.stringify(YEET_SOURCE)}
      export async function run(mode) {
        const events = []
        const miss = left('missing')
        const work = () => mode === 'nested' ? right(miss)
          : mode === 'data' ? { _tag: 'Left', error: 'serialized' }
          : mode === 'hit' ? right(41) : miss
        const map = () => events.push('mapped')
        const result = await either(async function* () {
          if (mode === 'discard') {
            yield* attempt(work, map)
            events.push('continued')
          }
          const direct = yield* attempt(work, map)
          const operation = attempt(work, map)
          const indirect = yield* operation
          return right({ direct, indirect })
        })
        return { result, events, same: result === miss }
      }
    `
    for (const mode of ['discard', 'miss', 'nested', 'data', 'hit']) {
      const { runtime, optimized, code } = await runBoth(body, [mode])
      expect(code).not.toContain('function*')
      expect(optimized).toEqual(runtime)
    }
  })

  it('awaits a promise inside a Right from direct and saved attempts', async () => {
    const { runtime, optimized, code } = await runBoth(`
      import { attempt } from ${JSON.stringify(YEET_SOURCE)}
      export async function run() {
        const payload = Promise.resolve(42)
        return either(async function* () {
          const direct = yield* attempt(() => right(payload))
          const operation = attempt(() => right(payload))
          const indirect = yield* operation
          return direct === 42 && indirect === 42
        })
      }
    `)
    expect(code).not.toContain('function*')
    expect(runtime).toMatchObject({ _tag: 'Right', value: true })
    expect(optimized).toEqual(runtime)
  })

  it('maps rejected payloads before resuming direct and wrapped attempts', async () => {
    const body = `
      import { attempt } from ${JSON.stringify(YEET_SOURCE)}
      export async function run(wrapped) {
        const events = []
        const work = () => right(Promise.reject("jam"))
        const map = cause => { events.push(cause); return "broken" }
        const result = await either(async function* () {
          if (wrapped) {
            const step = attempt(work, map)
            yield* step
          }
          yield* attempt(work, map)
          events.push("resumed")
        })
        return [result.error,events]
      }
    `
    for (const wrapped of [false, true]) {
      const { runtime, optimized, code } = await runBoth(body, [wrapped])
      expect(code).not.toContain('function*')
      expect(runtime).toEqual(['broken', ['jam']])
      expect(optimized).toEqual(runtime)
    }
  })

  it('runs direct and wrapped attempt steps once and propagates mapped errors', async () => {
    const body = `
      import { attempt as read } from ${JSON.stringify(YEET_SOURCE)}
      const wrapped = fn => read(fn, cause => ({ _tag: 'Offline', cause }))
      export async function run(fail) {
        let calls = 0
        const result = await either(async function* () {
          const first = yield* read(() => ++calls)
          const operation = wrapped(async () => {
            calls++
            if (fail) throw 'lost'
            return 2
          })
          const second = yield* operation
          return first + second
        })
        return { calls, result }
      }
    `
    for (const fail of [false, true]) {
      const { runtime, optimized } = await runBoth(body, [fail])
      expect(simplify(optimized)).toEqual(simplify(runtime))
      expect(simplify(optimized)).toEqual({
        calls: 2,
        result: fail
          ? { _tag: 'Left', error: { _tag: 'Offline', cause: 'lost' } }
          : { _tag: 'Right', value: 3 },
      })
    }
  })

  it('matches runtime behavior for async yield* await and capture(fn)', async () => {
    const body = `
      async function getUser(id) {
        await Promise.resolve()
        return id === '1' ? right({ id }) : left('MissingUser')
      }

      export async function run(id) {
        return either(async function* () {
          const user = yield* await getUser(id)
          const risky = yield* await capture(() => {
            if (id === 'boom') throw new Error('boom')
            return 'ok'
          })
          return { user, risky }
        })
      }
    `

    const success = await runBoth(body, ['1'])
    expect(simplifyEither(success.optimized)).toEqual(
      simplifyEither(success.runtime),
    )

    const missing = await runBoth(body, ['missing'])
    expect(simplifyEither(missing.optimized)).toEqual(
      simplifyEither(missing.runtime),
    )

    const thrown = await runBoth(body, ['boom'])
    expect(simplifyEither(thrown.optimized)).toEqual(
      simplifyEither(thrown.runtime),
    )
  })

  it('lowers async either bodies that consume bounded stream helpers', async () => {
    const body = `
      import { json } from ${JSON.stringify(STREAM_SOURCE)}

      export async function run() {
        return either(async function* () {
          const payload = yield* await json(
            new TextEncoder().encode('{"ok":true}')
          )
          return payload
        })
      }
    `

    const { runtime, optimized, code } = await runBoth(body)

    expect(simplifyEither(optimized)).toEqual(simplifyEither(runtime))
    expect(code).toContain('json._observe')
    expect(code).toContain('_tag === "Left"')
    expect(code).not.toContain('function*')
  })

  it('lowers structured stream item loops from yeet stream helpers', async () => {
    const body = `
      import { ndjson } from ${JSON.stringify(STREAM_SOURCE)}

      export async function run(bad) {
        const source = bad ? '{"id":' : '{"id":1}\\n{"id":2}\\n'

        return either(async function* () {
          const ids = []
          for await (const next of ndjson(new TextEncoder().encode(source))) {
            const event = yield* next
            ids.push(event.id)
          }
          return ids
        })
      }
    `

    const success = await runBoth(body, [false])
    expect(simplifyEither(success.optimized)).toEqual(
      simplifyEither(success.runtime),
    )
    expect(simplifyEither(success.optimized)).toEqual({
      _tag: 'Right',
      value: [1, 2],
    })
    expect(success.code).toContain('for await')
    expect(success.code).toContain('_tag === "Left"')
    expect(success.code).not.toContain('yield* next')
    expect(success.code).not.toContain('function*')

    const failure = await runBoth(body, [true])
    expect(simplifyEither(failure.runtime)).toMatchObject({
      _tag: 'Left',
      error: { _tag: 'ParseError', format: 'ndjson' },
    })
    expect(simplifyEither(failure.optimized)).toMatchObject({
      _tag: 'Left',
      error: { _tag: 'ParseError', format: 'ndjson' },
    })
  })

  it('matches runtime behavior for async promise rejection capture', async () => {
    const body = `
      export async function run() {
        return either(async function* () {
          const value = yield* await capture(Promise.reject(new Error('rejected')))
          return value
        })
      }
    `

    const { runtime, optimized } = await runBoth(body)

    expect(simplifyEither(optimized)).toEqual(simplifyEither(runtime))
  })

  it('lowers capture without changing its local outcome boundary', async () => {
    const body = `
      export async function run(mode) {
        return either(async function* () {
          const attempt = await capture(() => {
            if (mode === 'left') return left('Unavailable')
            if (mode === 'reject') return Promise.reject(new Error('offline'))
            return Promise.resolve(right('ready'))
          })

          if (attempt._tag === 'Left') return 'fallback:' + attempt.error._tag
          return attempt.value
        })
      }
    `

    for (const mode of ['right', 'left', 'reject']) {
      const { runtime, optimized, code } = await runBoth(body, [mode])
      expect(simplifyEither(optimized)).toEqual(simplifyEither(runtime))
      expect(code).not.toContain('function*')
      expect(code).toContain('capture(')
    }
  })

  it('keeps checked outcomes on the runtime when a helper can forward a release', async () => {
    const { runtime, optimized, code } = await runBoth(`
      import { scoped, acquire, all, suppressed } from ${JSON.stringify(YEET_SOURCE)}
      function relay(input) { return input }
      export async function run() {
        const exit = await scoped(async function* () {
          yield* acquire(() => 1, { release: () => left('jam') })
        })
        const check = either(function* () { return yield* left('busy') })
        const receipt = validate(function* (check) {
          yield* check(relay(exit))
        })
        const explicit = validate(function* (check) {
          yield* check(left(suppressed('miss', ['flush'])))
        })
        return all([check, receipt, explicit])
      }
    `)
    expect(code.match(/validate\(function\*/g)).toHaveLength(2)
    expect(optimized).toEqual(runtime)
    expect(optimized).toMatchObject({
      error: {
        _tag: 'Suppressed',
        error: 'busy',
        suppressed: [{ cause: 'jam' }, { cause: 'flush' }],
      },
    })
  })

  it('matches runtime behavior for validate accumulation', async () => {
    const body = `
      function validateName(name) {
        return name.length > 0 ? right(name) : left('EmptyName')
      }

      function validateAge(age) {
        return age >= 0 ? right(age) : left('TooYoung')
      }

      export function run(input) {
        const events = []
        const result = validate(function* (check) {
          const name = yield* check(validateName(input.name))
          const age = yield* check(validateAge(input.age))
          events.push('after:' + name + ':' + age)
          return { name, age }
        })

        return { result, events }
      }
    `

    const valid = await runBoth(body, [{ name: 'Axel', age: 42 }])
    expect(simplify(valid.optimized)).toEqual(simplify(valid.runtime))

    const invalid = await runBoth(body, [{ name: '', age: -1 }])
    expect(simplify(invalid.optimized)).toEqual(simplify(invalid.runtime))
    expect(simplify(invalid.optimized)).toEqual({
      result: {
        _tag: 'Left',
        error: { _tag: 'ChecksFailed', errors: ['EmptyName', 'TooYoung'] },
      },
      events: ['after:undefined:undefined'],
    })
  })

  it('preserves validate return-expression effects when errors exist', async () => {
    const body = `
      export function run() {
        const events = []
        const result = validate(function* (check) {
          yield* check(left('Bad'))
          return events.push('return evaluated')
        })

        return { result, events }
      }
    `

    const { runtime, optimized } = await runBoth(body)

    expect(simplify(optimized)).toEqual(simplify(runtime))
    expect(simplify(optimized)).toEqual({
      result: {
        _tag: 'Left',
        error: { _tag: 'ChecksFailed', errors: ['Bad'] },
      },
      events: ['return evaluated'],
    })
  })

  it('matches runtime behavior for raw Left returns from accumulator combinators', async () => {
    const body = `
      export function run() {
        const validation = validate(function* () {
          return left('ReturnedLeft')
        })

        const first = firstOf(function* () {
          return left('ReturnedLeft')
        })

        return { validation, first }
      }
    `

    const { runtime, optimized } = await runBoth(body)

    expect(simplify(optimized)).toEqual(simplify(runtime))
    expect(simplify(optimized)).toEqual({
      validation: {
        _tag: 'Right',
        value: { _tag: 'Left', error: 'ReturnedLeft' },
      },
      first: { _tag: 'Left', error: { _tag: 'AllFailed', errors: [] } },
    })
  })

  it('keeps live failures through lowered partitions, including a producer defect', async () => {
    const { runtime, optimized, code } = await runBoth(`
      import { scoped, acquire, all, isEither } from ${JSON.stringify(YEET_SOURCE)}
      export async function run() {
        const exit = await scoped(async function* () {
          yield* acquire(() => 1, { release: () => left('jam') })
        })
        const { failures } = collect(function* () {
          yield exit
          throw 'broken'
        })
        return [failures[0] === exit, isEither(failures[1]), all([left('busy'), ...failures])]
      }
    `)
    expect(code).not.toContain('collect(function*')
    expect(optimized).toEqual(runtime)
    expect(optimized).toMatchObject([
      true,
      true,
      {
        error: {
          _tag: 'Suppressed',
          error: 'busy',
          suppressed: [{ cause: 'jam' }],
        },
      },
    ])
  })

  it('matches runtime behavior for collect partitioning', async () => {
    const body = `
      function parseItem(item) {
        return item.ok ? right(item.value) : left(item.error)
      }

      export function run(items) {
        const events = []
        const result = collect(function* () {
          for (let i = 0; i < items.length; i++) {
            yield parseItem(items[i])
          }

          return events.push('return evaluated')
        })

        return { result, events }
      }
    `

    const { runtime, optimized } = await runBoth(body, [
      [
        { ok: true, value: 1 },
        { ok: false, error: 'Nope' },
        { ok: true, value: 2 },
      ],
    ])

    expect(simplify(optimized)).toEqual(simplify(runtime))
    expect(simplify(optimized)).toEqual({
      result: { failures: [{ _tag: 'Left', error: 'Nope' }], values: [1, 2] },
      events: ['return evaluated'],
    })
  })

  it('matches runtime behavior for yielded variables in collect and firstOf', async () => {
    const body = `
      export function run() {
        const attempts = [left('cache'), left('db'), right('api')]
        const collected = collect(function* () {
          for (let i = 0; i < attempts.length; i++) {
            const attempt = attempts[i]
            yield attempt
          }
        })

        const first = firstOf(function* () {
          for (const attempt of attempts) {
            yield attempt
          }
        })

        return { collected, first }
      }
    `

    const { runtime, optimized } = await runBoth(body)

    expect(simplify(optimized)).toEqual(simplify(runtime))
    expect(simplify(optimized)).toEqual({
      collected: {
        failures: ['cache', 'db'].map((error) => ({ _tag: 'Left', error })),
        values: ['api'],
      },
      first: { _tag: 'Right', value: 'api' },
    })
  })

  it('keeps both consumers on the runtime when the iterator can fail on forced close', () => {
    for (const consumer of ['collect', 'firstOf']) {
      for (const body of [
        'using x = lease(); yield right(1)',
        'try { yield right(1) } finally { throw 42 }',
        'for (const item of source) { yield right(item) }',
      ]) {
        const reasons: string[] = []
        const source = `import { ${consumer}, right } from 'yeet'
          ${consumer}(function* () { ${body} })`
        expect(
          transformYeet(source, 'close.js', {
            onBailout(event) {
              reasons.push(event.reason)
            },
          }),
        ).toBeNull()
        expect(reasons).toEqual(['close'])
      }
    }
  })

  it('preserves empty searches, return effects, prior failures and finalizers', async () => {
    const source = `
      import {firstOf, all, either, left, right} from ${JSON.stringify(YEET_SOURCE)}
      export function run(steps, broken) {
        const events = []
        const result = firstOf(function* () {
          try {
            for (const step of steps) {
              events.push(step)
              if (step === 'stop') return events.push('returned')
              if (step === 'throw') throw 'read'
              yield step === 'miss' ? left('Missing') : right(step)
            }
          } finally {
            events.push('closed')
            if (broken) throw 'release'
          }
        })
        const primary = either(function* () { return yield* left('busy') })
        return {result, events, batch: all([primary, result])}
      }`
    const transformed = transformYeet(source, 'first.js', {
      moduleNames: [YEET_SOURCE],
    })
    expect(transformed?.optimized).toBe(1)
    expect(transformed?.code).toContain('firstOf(function*')
    const runtime = await importCode(source)
    const lowered = await importCode(transformed!.code)
    await checkProperty(
      'first-of-boundaries',
      fc.property(
        fc.array(fc.constantFrom('stop', 'throw', 'miss', 'hit'), {
          maxLength: 8,
        }),
        fc.boolean(),
        async (steps, broken) => {
          expect(lowered.run(steps, broken)).toEqual(runtime.run(steps, broken))
        },
      ),
    )
  })

  it('keeps fallback on the runtime when a candidate can carry cleanup', async () => {
    const { runtime, optimized, code } = await runBoth(`
      import { scoped, acquire, all, suppressed } from ${JSON.stringify(YEET_SOURCE)}
      export async function run() {
        const exit = await scoped(async function* () {
          yield* acquire(() => 1, { release: () => left('jam') })
        })
        const win = either(function* () { return 7 })
        return [
          firstOf(function* () { yield exit; yield win }),
          firstOf(function* () { yield left(suppressed('miss', ['jam'])); yield right(7) }),
          all([left('busy'), firstOf(function* () { yield exit })])
        ]
      }
    `)
    expect(code.match(/firstOf\(function\*/g)).toHaveLength(3)
    expect(optimized).toEqual(runtime)
    const jam = { _tag: 'CleanupFailed', failures: [{ cause: 'jam' }] }
    expect(optimized).toMatchObject([
      { _tag: 'Left', error: jam },
      { _tag: 'Left', error: jam },
      {
        _tag: 'Left',
        error: {
          _tag: 'Suppressed',
          error: 'busy',
          suppressed: [{ cause: 'jam' }],
        },
      },
    ])
  })

  it('matches runtime behavior for firstOf success and all-failed paths', async () => {
    const body = `
      export function run(dbWorks) {
        const events = []
        const result = firstOf(function* () {
          events.push('attempt:cache')
          yield left('cache:failed')

          events.push('attempt:db')
          yield dbWorks ? right('db') : left('db:failed')

          return events.push('return evaluated')
        })

        return { result, events }
      }
    `

    const success = await runBoth(body, [true])
    expect(simplify(success.optimized)).toEqual(simplify(success.runtime))
    expect(simplify(success.optimized)).toEqual({
      result: { _tag: 'Right', value: 'db' },
      events: ['attempt:cache', 'attempt:db'],
    })

    const failed = await runBoth(body, [false])
    expect(simplify(failed.optimized)).toEqual(simplify(failed.runtime))
    expect(simplify(failed.optimized)).toEqual({
      result: {
        _tag: 'Left',
        error: { _tag: 'AllFailed', errors: ['cache:failed', 'db:failed'] },
      },
      events: ['attempt:cache', 'attempt:db', 'return evaluated'],
    })
  })
})

it('preserves rejection handling when a local producer is inlined', async () => {
  const { runtime, optimized, code } = await runBoth(`
    import {recover} from ${JSON.stringify(YEET_SOURCE)}
    function issue(ticket) {
      if(ticket) return left({_tag:'Missing',ticket})
      return right(0)
    }
    export function run(){
      return recover(issue(1),{Missing:e=>Promise.reject(e.ticket)})
    }`)
  expect(code).not.toContain('issue(1)')
  expect(simplify(optimized)).toEqual(simplify(runtime))
  expect(optimized).toMatchObject({
    _tag: 'Left',
    error: { _tag: 'Rejected', cause: 1 },
  })
})

it('observes pending recovery inputs and handlers in lowered flows', async () => {
  for (const mode of ['input', 'handler', 'pending', 'sync']) {
    const { runtime, optimized } = await runBoth(
      `
      import {recover} from ${JSON.stringify(YEET_SOURCE)}
      export function run(mode) {
        const miss = left({_tag:'Missing',id:2})
        const input = mode==='input' ? Promise.reject('read') : mode==='pending' ? Promise.resolve(miss) : miss
        return either(async function* () {
          return yield* recover(input, {
            Missing: e => mode==='handler' ? Promise.reject('cache') : Promise.resolve(right(e.id))
          })
        })
      }`,
      [mode],
    )
    expect(simplify(optimized)).toEqual(simplify(runtime))
  }
})

it('preserves a directly joined fork and its release failure under immediate observation', async () => {
  const { runtime, optimized, code } = await runBoth(`
    import { scoped, acquire } from ${JSON.stringify(YEET_SOURCE)}
    export async function run(){
      return await scoped(s=>s.fork(async function*(){
        yield* acquire(()=>1,{release:()=>left("jam")})
        return yield* left("busy")
      }))
    }
  `)
  expect(runtime).toMatchObject({
    error: {
      _tag: 'Suppressed',
      error: 'busy',
      suppressed: [{ cause: 'jam' }],
    },
  })
  expect(optimized).toEqual(runtime)
  expect(code).toContain('.fork(')
})
