import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))

// Compile inside the package so self-references resolve through the same
// export map as an installed consumer. Never load src/ through a path alias.
function snippets(file: string) {
  const markdown = readFileSync(join(root, file), 'utf8')
  const blocks = Array.from(
    markdown.matchAll(/^```ts\n([\s\S]*?)^```/gm),
    (m) => m[1]!,
  )
  return (marker: string) => {
    const matches = blocks.filter((code) => code.includes(marker))
    if (matches.length !== 1)
      throw new Error(
        `${file}: expected one TypeScript example containing ${marker}`,
      )
    return matches[0]!
  }
}

// Use the reader-visible comment as the expected type. A stale comment
// must fail even when the example still compiles and runs.
function checked(code: string, name: string, actual: string) {
  const match = /^\/\/ (?:.*? → |\w+: )?((?:Either|Exit|Promise)<.*>)$/m.exec(
    code,
  )
  if (!match) throw new Error(`Missing result type comment for ${name}`)
  return `${code}\ntype ${name} = Check<Same<${actual}, ${match[1]}>>`
}

const readme = snippets('README.md')
const compose = snippets('docs/composition.md')
const stream = snippets('docs/streams.md')
const schemas = snippets('docs/serialization.md')
const concurrency = snippets('docs/concurrency.md')
const release = snippets('docs/releases/v0.10.0.md')

const prelude = `
import assert from 'node:assert/strict'
import * as y from '@big-time/yeet'
import type { Rejected, Exit, Timeout } from '@big-time/yeet'
type Check<T extends true> = T
type Same<A,B> = 0 extends (1 & A) ? false : [A,B] extends [B,A] ? true : false
`

const examples = {
  diagnostics: `
${checked(snippets('docs/diagnostics.md')('const trace = createTrace()'), 'Traced', 'typeof outcome')}
assert.deepEqual(live.pending.map(event => event.kind), ['scoped','release'])
assert.equal(JSON.parse(report).pending.length, 0)
assert.deepEqual(outcome, y.left({_tag:'Declined'}))
`,
  explanation: `
${checked(snippets('docs/diagnostics.md')("named('charge-card'"), 'Charge', 'typeof payment')}
assert.equal(report.roots[0]?.origin?.label,'charge-card')
assert.equal(report.roots[0]?.failedReleases[0]?.label,'ledger')
assert.equal(report.roots[0]?.root.primaryTag,'Declined')
`,
  backpressure: `
${checked(snippets('docs/diagnostics.md')('const trace = createTrace({ capacity: 64 })'), 'Broadcast', 'typeof result')}
type Live = Check<Same<typeof live, readonly import('@big-time/yeet/diagnostics').PendingOperation[]>>
assert.equal(live.find(op=>op.kind==='broadcast.producer')?.state,'blocked')
assert.ok(live.some(op=>op.kind==='broadcast.consumer' && op.name==='archive' && op.lag===2))
assert.deepEqual(result,y.right({archive:3,preview:true}))
`,
  claims: `
import type {Either} from '@big-time/yeet'
${checked(readme('function approve'), 'Policy', 'ReturnType<typeof approve>')}
${readme('function receipt')}
${checked(readme('function postBatch'), 'Batch', 'ReturnType<typeof postBatch>')}
type ClaimError =
 | { readonly _tag: 'InvalidAmount'; readonly cents: number }
 | { readonly _tag: 'LiveDemo'; readonly id: string }
 | Rejected
const claims = [{id:'A', cents:12, liveDemo:false}, {id:'B', cents:3, liveDemo:true}]
${compose('yield approve(claim)')}
type Errors = Check<Same<typeof errors, ClaimError[]>>
assert.deepEqual(values, [12])
assert.equal(receipt(claims[1]!), 'Send claim B to a human')
const posted: string[] = []
const result = await postBatch(new AbortController().signal, (async function*(){yield claims[0]!})(), async () => ({
  async post(id) { posted.push(id) },
  async close() { posted.push('closed') },
}))
assert.deepEqual(result, y.right(1))
assert.deepEqual(posted, ['A','closed'])
${checked(readme('function reimburse'), 'Reimbursement', 'ReturnType<typeof reimburse>')}
let payments = 0
const pay = async (cents: number) => { payments++; return String(cents) }
assert.deepEqual(decision, y.left({_tag:'LiveDemo',id:'A17'}))
assert.deepEqual(await reimburse(claims[1]!,pay), y.left({_tag:'LiveDemo',id:'B'}))
assert.equal(payments,0)
assert.deepEqual(await reimburse(claims[0]!,pay), y.right('12'))
assert.equal(payments,1)
assert.equal(y.outcomeTag(await reimburse(claims[0]!,()=>{throw 'offline'})), 'Rejected')
assert.equal(y.outcomeTag(await reimburse(claims[0]!,()=>Promise.reject('offline'))), 'Rejected')
if (decision._tag === 'Left') {
  // @ts-expect-error a failure has no success payload
  decision.value
}
`,
  recovery: `
${checked(compose('function receipt'), 'Result', 'ReturnType<typeof receipt>')}
const missing = left({ _tag:'Missing', id:1 })
assert.deepEqual(receipt(missing, new Map()), left({_tag:'CacheMiss', id:1}))
assert.deepEqual(receipt(missing, new Map([[1,'hit']])), right('hit'))
// @ts-expect-error recovery only accepts tags present on the input
if (false) recover(missing, { Denied: () => right('no') })
`,
  schema: `
import type {Either} from '@big-time/yeet'
import type {InvalidInput} from '@big-time/yeet/schema'
${checked(compose('const ticketSchema'), 'TicketResult', 'typeof ticket')}
${checked(compose('function fare'), 'Fare', 'ReturnType<typeof fare>')}
assert.deepEqual(ticket, y.right({id:'17',cents:1201}))
assert.equal(y.outcomeTag(await fare(null)), 'InvalidInput')
`,
  checks: `
import type {Either} from '@big-time/yeet'
${checked(compose('function checkForm'), 'Form', 'typeof form')}
assert.deepEqual(form, y.left(['InvalidAmount','MissingReceipt']))
`,
  guard: `
${compose('function filedBy')}
type Clerk = Check<Same<y.InferA<ReturnType<typeof filedBy>>, string>>
assert.deepEqual(filedBy({status:'signed',clerk:'Ada'}), y.right('Ada'))
assert.equal(y.outcomeTag(filedBy({status:'draft'})), 'Unsigned')
// @ts-expect-error signed receipts require the clerk
if (false) filedBy({status:'signed'})
`,
  attempt: `
import type {Either} from '@big-time/yeet'
type User = {id:string}
${compose('function lookup')}
assert.equal(y.outcomeTag(await lookup('a', async () => { throw 'offline' })), 'UserUnavailable')
type Ticket = { cents: number }
type DisputedFare = { _tag:'DisputedFare' }
type ReceiptLost = { _tag:'ReceiptLost' }
const ticket = {cents:5}
const bank = { credit(t: Ticket): y.Either<DisputedFare,Ticket> {return y.right(t)} }
const classifyCableFault = (): ReceiptLost => ({_tag:'ReceiptLost'})
${checked(compose('const refund ='), 'Refund', 'typeof refund')}
assert.deepEqual(refund,y.right(ticket))
`,
  fallback: `
import type {Either} from '@big-time/yeet'
type Policy = { allowed: boolean }
const id = 'policy'
const readCache = (_id:string): y.Either<'Miss'|'Corrupt',Policy> => y.left('Miss')
const readLocalArchive = (_id:string): y.Either<'Offline',Policy> => y.right({allowed:true})
const readLedger = readLocalArchive
${checked(compose('function findPolicy'), 'Lookup', 'ReturnType<typeof findPolicy>')}
${checked(compose('const policy = firstOf'), 'Fallback', 'typeof policy')}
assert.deepEqual(policy,findPolicy(id))
// @ts-expect-error firstOf only accepts yielded candidates
if (false) firstOf(function*(){return {allowed:true}})
`,
  inputs: `
import type {Either} from '@big-time/yeet'
type ReceiptError = 'Missing'
type PolicyError = 'Offline'
type Receipt = {id:string}
type Policy = {allowed:boolean}
const id = 'r'
const ids = [id]
const fetchReceipt = async (id:string): Promise<y.Either<'Missing',Receipt>> => y.right({id})
const fetchPolicy = async (_id:string): Promise<y.Either<'Offline',Policy>> => y.right({allowed:true})
${checked(compose('const packet ='), 'Packet', 'typeof packet')}
${compose('await collectAll')}
assert.deepEqual(packet,y.right([{id}, {allowed:true}]))
assert.deepEqual(values, [{id}])
assert.deepEqual(errors, [])
`,
  releaseFailure: `
${checked(concurrency('const saved = await scoped'), 'Saved', 'typeof saved')}
assert.deepEqual(saved,y.left({_tag:'FlushFailed',id:7}))
`,
  deadline: `
const request = new Request('https://example.invalid')
const claimId = 'c'
type Busy = { _tag:'Busy' }
type Missing = { _tag:'Missing' }
type Receipt = {id:string}
let calls = 0
const ledger = {async readReceipt(id:string, signal:AbortSignal):Promise<y.Either<Busy|Missing,Receipt>> {
  return ++calls === 1 ? y.left({_tag:'Busy'}) : y.right({id})
}}
${checked(concurrency('const result = await deadline'), 'Timed', 'typeof result')}
assert.deepEqual(result,y.right({id:claimId}))
assert.equal(calls,2)
`,
  stream: `
import type {StreamError} from '@big-time/yeet/stream'
${checked(stream('function readClaims'), 'Feed', 'ReturnType<typeof readClaims>')}
const feed = await readClaims(new Response('bad\\n42\\n'),new AbortController().signal)
assert.deepEqual(feed,y.right({records:[42],malformed:1}))
`,
  serialization: `
import type {Either} from '@big-time/yeet'
import type {InvalidInput} from '@big-time/yeet/schema'
const input: unknown = JSON.parse(JSON.stringify(y.right({id:'17',email:'a@example.org'})))
${schemas('const ApiError = z.object')}
${checked(schemas('const decoded = await parse'), 'Decoded', 'typeof decoded')}
assert.deepEqual(decoded,y.right(y.left({code:'Denied',message:'Ask the account owner'})))
assert.equal(y.outcomeTag(await parse(HydratedUserResult,{_tag:'Left',error:{code:'Denied'}})), 'InvalidInput')
${schemas('const parsed = await SerializedUserResult')}
${schemas('if (parsed.issues')}
${schemas('if (hydrated.issues')}
${schemas('const SerializedUserExit')}
assert.ok(hydrated.issues === undefined && hydrated.value instanceof y.Right)
`,
  release: `
import type {Either} from '@big-time/yeet'
import {z} from 'zod'
import type { InvalidInput } from '@big-time/yeet/schema'
const claimSchema = z.object({ id:z.string(), cents:z.string().transform(Number).pipe(z.int().positive()) })
type Receipt = {id:string}
type Declined = {_tag:'Declined'}
const bank = {async pay(claim:z.output<typeof claimSchema>):Promise<y.Either<Declined,Receipt>> {return y.right({id:claim.id})}}
${checked(release('function reimburse'), 'Payment', 'ReturnType<typeof reimburse>')}
assert.deepEqual(await reimburse({id:'r',cents:'1201'}),y.right({id:'r'}))
`,
}

const cwd = mkdtempSync(join(root, '.yeet-docs-'))
try {
  for (const [file, body] of Object.entries(examples)) {
    writeFileSync(join(cwd, `${file}.mts`), prelude + body)
  }
  writeFileSync(
    join(cwd, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        target: 'esnext',
        module: 'nodenext',
        types: ['node'],
        noEmit: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
      },
    }),
  )
  const run = (runtime: string, args: string[]) =>
    execFileSync(runtime, args, { cwd, stdio: 'inherit' })
  run(process.execPath, [
    join(root, 'node_modules/typescript/bin/tsc'),
    '-p',
    cwd,
  ])
  for (const runtime of ['node', 'bun']) {
    for (const file of Object.keys(examples)) run(runtime, [`${file}.mts`])
    console.log(
      `${Object.keys(examples).length} documentation scenarios passed on ${runtime}`,
    )
  }
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
