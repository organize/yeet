import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const withLab = process.argv.includes('--lab')

// A signature on its own already shows the type. For working code, keep
// at least one inferred result visible, including in partial recipe excerpts.
function checkTypeComments(file: string, markdown: string) {
  let count = 0
  for (const block of markdown.matchAll(/^```ts\n([\s\S]*?)^```/gm)) {
    const code = block[1]!
    if (
      code.startsWith('type ') &&
      !/^(?:const |function |async |import )/m.test(code)
    )
      continue
    if (
      !/\/\/ (?:[^\n]*? → |[\w. ]+: |(?:Either|Exit|DelegablePromise)<)/.test(
        code,
      )
    ) {
      const line = markdown.slice(0, block.index).split('\n').length
      throw new Error(`${file}:${line} add a comment showing an inferred type`)
    }
    count++
  }
  return count
}

function prose(markdown: string) {
  return markdown.replace(/^```[^\n]*\n[\s\S]*?^```/gm, '')
}

// Follow links as a reader would, relative to the page that contains them.
// Historical release pages retain the navigation of their own versions.
function checkNavigation() {
  const pages = [
    'README.md',
    'docs/releases/v0.17.0.md',
    ...readdirSync(join(root, 'docs'))
      .filter((file) => file.endsWith('.md'))
      .map((file) => `docs/${file}`),
  ]
  if (withLab) {
    for (const file of readdirSync(join(root, 'lab'))) {
      if (file.endsWith('.md')) pages.push(`lab/${file}`)
    }
  }
  const anchors = new Map<string, Set<string>>()
  const errors: string[] = []
  let links = 0
  let annotated = 0
  for (const file of pages) {
    const markdown = readFileSync(join(root, file), 'utf8')
    annotated += checkTypeComments(file, markdown)
    const source = prose(markdown)
    for (const match of source
      .replace(/`[^`\n]*`/g, 'code')
      .matchAll(/\[[^\]\n]*\]\(([^)\s]*)\)/g)) {
      const target = match[1]!
      if (/^(?:[a-z]+:|\/\/)/i.test(target)) continue
      const [path, fragment] = decodeURIComponent(target).split('#')
      const destination = join(root, dirname(file), path || basename(file))
      links++
      if (
        !file.startsWith('lab/') &&
        relative(root, destination).split(sep)[0] === 'lab'
      ) {
        errors.push(`${file} links to lab material: ${target}`)
        continue
      }
      if (!existsSync(destination)) {
        errors.push(`${file} links to missing ${target}`)
        continue
      }
      if (!fragment || !destination.endsWith('.md')) continue
      if (!anchors.has(destination)) {
        const ids = new Set<string>()
        const page = prose(readFileSync(destination, 'utf8'))
        for (const heading of page.matchAll(/^#{1,6} (.+)$/gm)) {
          const slug = heading[1]!
            .trim()
            .toLowerCase()
            .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
            .replace(/[^\p{L}\p{N}\s_-]/gu, '')
            .replaceAll(' ', '-')
          let id = slug
          for (let n = 1; ids.has(id); n++) id = `${slug}-${n}`
          ids.add(id)
        }
        anchors.set(destination, ids)
      }
      if (!anchors.get(destination)?.has(fragment))
        errors.push(`${file} links to missing heading ${target}`)
    }
  }
  if (errors.length) throw new Error(errors.join('\n'))
  console.log(
    `${links} local documentation links checked, ${annotated} examples with type comments`,
  )
}
checkNavigation()

// Compile inside the package so self-references resolve through the same
// export map as an installed consumer. Never load src/ through a path alias.
function snippets(
  file: string,
  language: 'ts' | 'diff' | 'text' | 'json' = 'ts',
) {
  const markdown = readFileSync(join(root, file), 'utf8')
  const blocks = [
    ...markdown.matchAll(/^```(ts|diff|text|json)\n([\s\S]*?)^```/gm),
  ]
    .filter((match) => match[1] === language)
    .map((match) => match[2]!)
  return (marker: string) => {
    const matches = blocks.filter((code) => code.includes(marker))
    if (matches.length !== 1)
      throw new Error(
        `${file}: expected one ${language} example containing ${marker}`,
      )
    return matches[0]!
  }
}

// Use the reader-visible comment as the expected type. A stale comment
// must fail even when the example still compiles and runs.
let contracts = 0
function checked(code: string, name: string, actual: string) {
  const match =
    /^\/\/ (?:.*? → |\w+: )?((?:Left|Either|Exit|Promise|DelegablePromise|Resource)<.*>)$/m.exec(
      code,
    )
  if (!match) throw new Error(`Missing result type comment for ${name}`)
  contracts++
  return `${code}\ntype ${name} = Check<Same<${actual}, ${match[1]}>>`
}

const readme = snippets('README.md')
const guide = snippets('docs/README.md')
const compose = snippets('docs/composition.md')
const stream = snippets('docs/streams.md')
const testing = snippets('docs/testing.md')
const schemas = snippets('docs/serialization.md')
const concurrency = snippets('docs/concurrency.md')
const release = snippets('docs/releases/v0.10.0.md')
const edition = snippets('docs/releases/v0.13.0.md')
const ferry = snippets('docs/releases/v0.17.0.md')
const hotel = snippets('docs/releases/v0.16.0.md')

const prelude = `
import assert from 'node:assert/strict'
import * as y from '@big-time/yeet'
import * as resultsAPI from '@big-time/yeet/result'
import type { Rejected, Exit, Timeout, DelegablePromise } from '@big-time/yeet'
type Check<T extends true> = T
type Same<A,B> = 0 extends (1 & A) ? false : [A,B] extends [B,A] ? true : false
`

// Apply the reader-visible repair and check the displayed trace excerpt.
const ticketExample = readme('function sales(')
const diff = snippets('README.md', 'diff')
const comparison = diff('- choose ').trimEnd().split('\n')
const ticketPatch = diff('const ticket =').trimEnd().split('\n')
function patchSide(omit: '+' | '-') {
  return ticketPatch
    .filter((line) => !line.startsWith(omit))
    .map((line) => line.slice(1))
    .join('\n')
}
const before = patchSide('+')
if (!ticketExample.includes(before))
  throw new Error('README repair no longer applies')
const repairedSales = ticketExample.replace(before, patchSide('-'))
const repairedFunction = repairedSales.slice(
  repairedSales.indexOf('function sales('),
  repairedSales.indexOf('const report ='),
)

function labExamples() {
  const recipes = snippets('lab/recipes.md')
  return {
    telegram: `
import { scoped, right } from '@big-time/yeet'
${checked(snippets('lab/nightmare-telegram.md')('function scan<T>'), 'TelegramExit', 'typeof result')}
assert.deepEqual(result, right(0))
`,
    passport: `
type Stamp = { serial: number }
type Receipt = { paid: number }
type Manifest = { stamp: Stamp; receipt: Receipt }
${snippets('lab/nightmare-passport.md')('async function* counter()')}
type Both = Check<Same<ReturnType<typeof counter>, AsyncGenerator<'passport' | 'invoice', Manifest, Stamp & Receipt>>>
`,
    sameTurnReceipt: `
${checked(recipes('function printAccepted('), 'Receipt', 'ReturnType<typeof printAccepted>')}
for (const mode of ['ok', 'refuse', 'stop', 'queued']) {
  const parent = new AbortController()
  const events: string[] = []
  const stop = () => {
    events.push('stop')
    parent.abort('closed')
  }
  const exit = await printAccepted(parent.signal, () => {
    if (mode === 'refuse') return y.left('WrongFrame')
    if (mode === 'stop') stop()
    if (mode === 'queued') queueMicrotask(stop)
    return y.right(42)
  }, (frame) => { events.push('print ' + frame) })
  assert.deepEqual(events, mode === 'ok' ? ['print 42'] : mode === 'refuse' ? [] :
    mode === 'stop' ? ['stop'] : ['print 42','stop'])
  assert.deepEqual(exit, mode === 'ok' ? y.right(42) : mode === 'refuse' ?
    y.left('WrongFrame') : y.left(y.aborted('closed')))
}
`,
    paletteLoan: `
${checked(recipes('function colourTile('), 'Palette', 'ReturnType<typeof colourTile>')}
for (const mode of ['ok', 'missing', 'cancel', 'defect']) {
  const parent = new AbortController()
  const tile = new Uint8Array([1, 2])
  const calls: number[] = []
  let borrowed: Uint8Array | undefined
  const exit = await colourTile(parent.signal, () => tile, async (slot, signal) => {
    borrowed = slot
    calls.push(slot[0]!)
    if (mode === 'cancel') parent.abort('closed')
    await Promise.resolve()
    assert.equal(signal.aborted, mode === 'cancel')
    assert.equal(tile.byteLength, 2)
    assert.equal(slot.byteLength, 2)
    if (mode === 'defect') throw 'offline'
    if (mode === 'missing') return y.left('Missing')
    slot[1] = slot[0]! * 10
    return y.right(undefined)
  })
  assert.equal(tile.byteLength, 0)
  assert.equal(borrowed?.byteLength, 0)
  assert.deepEqual(calls, mode === 'ok' ? [1,2] : [1])
  assert.deepEqual(exit, mode === 'ok' ? y.right([10,20]) : mode === 'missing' ?
    y.left('Missing') : mode === 'cancel' ? y.left(y.aborted('closed')) : y.left(y.rejected('offline')))
}
`,
  }
}

const examples = {
  ...(withLab ? labExamples() : {}),

  ferryRetry: `
${checked(ferry('function readFare('), 'Fare', 'typeof fare')}
assert.deepEqual(fare, y.right(700))
assert.equal(calls, 2)
`,
  ferryManifest: `
${checked(ferry('const manifest ='), 'Manifest', 'typeof manifest')}
assert.deepEqual(manifest, y.right('closed'))
`,
  hotelRelease: `
${hotel('function desk(')}
assert.ok(report._tag === 'Left')
const receipt = formatFailure(report.error)
type Receipt = Check<Same<typeof receipt, string>>
assert.equal(receipt, ${JSON.stringify(snippets('docs/releases/v0.16.0.md', 'text')('Changed:charges').trimEnd())})
${checked(hotel('const deskStatus ='), 'DeskStatus', 'typeof deskStatus')}
assert.deepEqual(deskStatus, y.right({ room: 17, key: 'ready' }))
`,
  parcel: `
${checked(snippets('docs/recipes.md')('const parcel ='), 'Parcel', 'typeof parcel')}
assert.deepEqual(parcel, y.right({ ticket: 17, label: 'FRAGILE' }))
`,
  reviewer: `
import { scoped } from '@big-time/yeet'
async function* modelTokens(_signal: AbortSignal) { yield 'Hello' }
async function* reviewerCommands(_signal: AbortSignal) { yield { stop: false } }
${checked(concurrency('const draft = await scoped'), 'Draft', 'typeof draft')}
assert.deepEqual(draft, y.right('Hello'))
`,
  cachedFare: `
${checked(concurrency('function readFare('), 'Fare', 'typeof fare')}
assert.deepEqual(fare, y.right(700))
assert.deepEqual(await scoped(() => readFare('D1')), y.left({ _tag: 'Missing', id: 'D1' }))
`,
  optimizerTuple: `
import type {Either} from '@big-time/yeet'
${checked(snippets('docs/optimizer.md')('const fares = all'), 'Fares', 'typeof fares')}
assert.deepEqual(fares, y.right([70, 90]))
`,
  optimizerAlias: `
import type {Either} from '@big-time/yeet'
${checked(snippets('docs/optimizer.md')('either as e'), 'Alias', 'typeof result')}
assert.deepEqual(result, y.right(42))
`,
  viteConfig: `
${snippets('docs/optimizer.md')('// vite.config.ts')}
`,
  bailout: `
${snippets('docs/optimizer.md')('onBailout(event)')}
assert.ok(plugin)
`,
  wireBranches: `
${schemas("JSON.stringify(left('Nope'))")}
${schemas('class NotFound')}
assert.equal(JSON.stringify(left('Nope')), '{"_tag":"Left","error":"Nope"}')
assert.equal(JSON.stringify(right({id:'user-1'})), '{"_tag":"Right","value":{"id":"user-1"}}')
assert.deepEqual(left(new NotFound('User not found')).toJSON(),
  {_tag:'Left',error:{_tag:'NotFound',message:'User not found'}})
`,
  trustedWire: `
const json = JSON.stringify(y.right({ id: 'user-1' }))
${schemas('const parsed = JSON.parse(json)')}
assert.deepEqual(fromJSON(parsed), y.right({ id: 'user-1' }))
`,
  requiredReply: `
${stream('async function* desk()')}
assert.equal(question.value, 'passport')
assert.deepEqual(end, { done: true, value: 7 })
`,
  exactPayment: `
import { ndjson } from '@big-time/yeet/stream'
const body = new Response('{"paymentId":9007199254740993}\\n')
${stream('const payments = ndjson')}
const rows = []
for await (const payment of payments) rows.push(payment)
assert.deepEqual(rows,[y.right({ paymentId: 9007199254740993n })])
`,
  providerEvent: `
import type { StreamError } from '@big-time/yeet/stream'
type ReadFailure = Exclude<StreamError, y.CleanupFailed | y.Suppressed>
type ProviderError = { readonly _tag: 'ProviderError'; readonly data: string }
type HandleProviderEventError = 'Closed'
const parent = new AbortController().signal
const url = 'data:text/event-stream,' + encodeURIComponent('event: error\\ndata: offline\\n\\n')
async function handleProviderEvent(_event: unknown): Promise<y.Either<HandleProviderEventError,void>> {
  return y.right(undefined)
}
${stream('const next of sse(')}
type Provider = Check<Same<typeof result, Exit<ReadFailure | ProviderError | HandleProviderEventError,'done'>>>
assert.deepEqual(result, y.left({ _tag: 'ProviderError', data: 'offline' }))
`,
  bodyLimit: `
import type { StreamError } from '@big-time/yeet/stream'
type ReadFailure = Exclude<StreamError, y.CleanupFailed | y.Suppressed>
const parent = new AbortController().signal
const request = new Response('receipt')
type ExtractTextError = 'Unreadable'
type IndexDocumentError = 'Unavailable'
type IndexedDocument = { text: string }
async function extractText(bytes: Uint8Array): Promise<y.Either<ExtractTextError,string>> {
  return y.right(new TextDecoder().decode(bytes))
}
async function indexDocument(text: string): Promise<y.Either<IndexDocumentError,IndexedDocument>> {
  return y.right({text})
}
${stream('const file = yield* bytes')}
type Indexed = Check<Same<typeof result, Exit<ReadFailure | ExtractTextError | IndexDocumentError, IndexedDocument>>>
assert.deepEqual(result, y.right({ text: 'receipt' }))
`,
  textDeltas: `
import type { StreamError } from '@big-time/yeet/stream'
type ReadFailure = Exclude<StreamError, y.CleanupFailed | y.Suppressed>
const parent = new AbortController().signal
const generation = { textStream: (async function* () {yield 'hot'; yield ' tea'})() }
const writes: string[] = []
const writer = { write(delta: string) { writes.push(delta) } }
const providerError = Promise.withResolvers<never>()
${checked(stream('const text = yield* collectText'), 'TextResult', 'typeof result')}
assert.deepEqual(result, y.right('hot tea'))
assert.deepEqual(writes, ['hot',' tea'])
`,
  quota: `
import type { Either } from '@big-time/yeet'
import type { DrainError } from '@big-time/yeet/stream'
const signal = new AbortController().signal
const generation = { textStream: (async function* () {yield 'hot'; yield ' tea'})() }
let used = 0
const meter = { full: () => used >= 3, add(n: number) { used += n } }
const writes: string[] = []
const writer = { write(delta: string) { writes.push(delta) } }
${checked(stream('if (meter.full())'), 'Quota', 'typeof result')}
assert.deepEqual(result,y.left('QuotaReached'))
assert.deepEqual(writes,['hot'])
`,

  quickStart: `
import type { Either } from '@big-time/yeet'
${checked(readme('function submit('), 'Amount', 'ReturnType<typeof submit>')}
assert.deepEqual(submit(0), y.left('InvalidAmount'))
assert.deepEqual(submit(50_000), y.right(500))
assert.deepEqual(submit(50_001), y.left('NeedsReview'))
`,
  travel: `
import type { Either, Left, Right } from '@big-time/yeet'
type Missing = { readonly _tag: 'Missing'; readonly id: string }
type Review = { readonly _tag: 'Review'; readonly id: string }
${checked(guide('function lookup('), 'Ticket', 'typeof ticket')}
assert.deepEqual(ticket, y.right(1200))
assert.deepEqual(lookup('C99'), y.left({ _tag: 'Missing', id: 'C99' }))
${checked(guide('function approve('), 'Approval', 'ReturnType<typeof approve>')}
assert.deepEqual(approve('A17'), y.right(1200))
assert.deepEqual(approve('C99'), lookup('C99'))
const review = y.left({ _tag: 'Review', id: 'B42' })
assert.deepEqual(approve('B42'), review)
${checked(guide('function fetchCopy('), 'Copy', 'typeof copy')}
assert.deepEqual(copy, ticket)
assert.deepEqual(await fetchCopy('C99'), lookup('C99'))
${checked(guide('function post('), 'Posted', 'typeof posted')}
assert.deepEqual(posted, y.left(y.cleanupFailed(['Jam'])))
assert.deepEqual(await post('B42', true), review)
assert.deepEqual(entries, ['A17'])
assert.deepEqual(await post('A17'), ticket)
${checked(guide('function approvedAmount('), 'Pair', 'typeof pair')}
assert.deepEqual(pair, y.right({ ari: 1200, bo: 750 }))
assert.deepEqual(approvedAmount('B42'), review)
assert.deepEqual(approvedAmount('D33'), lookup('D33'))
${checked(guide('const copies ='), 'Copies', 'typeof copies')}
assert.deepEqual(copies, y.right({ ari: 1200, bo: 90_000 }))
`,

  releasePress: `
${checked(concurrency('const jam ='), 'Printed', 'typeof edition')}
assert.deepEqual(edition, y.left(y.cleanupFailed([jam])))
`,
  eveningEdition: `
${readme('async function evening(')}
assert.deepEqual(report, y.right({ runs: 2 }))
const orders: string[][] = []
const audit = await checkSchedules(evening, ({ copies, result }, replay) => {
  orders.push(replay.decisions.map(d => d.selected))
  assert.equal(copies, 1)
  assert.deepEqual(result, y.left(y.suppressed({ _tag: 'Busy' }, [y.rejected({ _tag: 'Jam' })])))
  return y.right(undefined)
})
assert.deepEqual(audit, y.right({ runs: 2 }))
assert.deepEqual(orders, [['flush#1','wire#1'], ['wire#1','flush#1']])
`,
  ticketRace: `
${checked(ticketExample, 'Sales', 'ReturnType<typeof sales>')}
${readme('const passing = failure.contrast')}
assert.ok(report._tag === 'Left' && report.error._tag === 'Violation')
assert.deepEqual(report.error.error, {_tag:'Duplicate',ticket:1})
const passing = report.error.contrast?.passing
assert.ok(passing)
const failed = await schedule(sales, { replay:report.error, trace:true })
const passed = await schedule(sales, { replay:passing, trace:true })
assert.ok(failed._tag === 'Right' && passed._tag === 'Right')
const changes = formatTrace(failed.value, passed.value).split('\\n')
assert.deepEqual(['- ', '+ '].map(mark => changes.find(line => line.startsWith(mark))), ${JSON.stringify(comparison)})
${repairedFunction.replace('function sales(', 'function repaired(')}
const replayed = await schedule(repaired, { replay: report.error })
assert.ok(replayed._tag === 'Right')
assert.deepEqual(replayed.value.outcome, right({east:1,west:2}))
`,
  ticketRepair: `
${repairedSales}
assert.deepEqual(report, right({runs:6}))
`,
  delegation: `
import type {Either} from '@big-time/yeet'
${checked(compose('const account = either('), 'Observed', 'typeof observed')}
assert.equal(Promise.resolve(account),account)
assert.deepEqual(observed,y.right({team:'Finance',paid:3}))
assert.deepEqual(label,y.right('Finance paid 3 claims'))
`,
  promisedPayload: `
${compose('const answer = right(pending)')}
type Stored = Check<Same<typeof original, Promise<number>>>
type Delivered = Check<Same<typeof result, y.Either<Rejected, number>>>
assert.equal(original, pending)
assert.deepEqual(result, y.right(84))
`,
  directScope: `
${checked(concurrency('const printer = await scoped'), 'Printer', 'typeof printer')}
assert.ok(resultsAPI.isRight(printer))
assert.ok(['east','west'].includes(printer.value))
`,
  named: `
${checked(concurrency('const overview ='), 'Overview', 'typeof overview')}
assert.deepEqual(overview,y.right({account:'Finance',balance:1200}))
assert.deepEqual(summary,y.right({team:'Finance',paid:3}))
`,
  matching: `
${compose('function status(')}
type Status = Check<Same<ReturnType<typeof status>,number|'unavailable'>>
assert.equal(status(y.left({_tag:'Missing'})),0)
assert.equal(status(y.left(y.rejected('offline'))),'unavailable')
assert.equal(status(y.right(9)),9)
`,
  sharedFailures: `
${compose('function orderStatus(')}
type OrderStatus = Check<Same<ReturnType<typeof orderStatus>, number>>
assert.equal(orderStatus(y.left(y.aborted('gone'))),499)
assert.equal(orderStatus(y.left({_tag:'SoldOut'})),409)
assert.equal(orderStatus(y.right(42)),201)
`,
  attemptBudget: `
function fetch(_url: URL, options: {signal: AbortSignal}) {
  assert.equal(options.signal.aborted, false)
  return Promise.resolve({status:200})
}
${checked(concurrency('function checkMenu('), 'Menu', 'ReturnType<typeof checkMenu>')}
assert.deepEqual(await checkMenu(new URL('https://example.org'), new AbortController().signal),y.right(200))
`,
  retryDelays: `
import { schedule } from '@big-time/yeet/testing'
${checked(concurrency('function readBalance('), 'Balance', 'ReturnType<typeof readBalance>')}
const run = await schedule(async ({ now, signal }) => {
  const balance = await readBalance(now, signal)
  return { balance, elapsed: now() }
})
assert.ok(run._tag === 'Right')
assert.deepEqual(run.value.outcome, { balance: y.right(17), elapsed: 15 })
`,
  transaction: `
const tickets = new Set<number>()
function printTicket(id: number) { tickets.add(id); return {flush: () => y.right(undefined)} }
${checked(snippets('docs/recipes.md')('function bookCabin('), 'Booking', 'ReturnType<typeof bookCabin>')}
let attempts = 0
const result = await bookCabin(() => ({
  commit: () => ++attempts === 1 ? y.left({_tag:'Busy'}) : y.right(17),
  rollbackUnlessCommitted: () => y.right(undefined),
}), printTicket)
assert.deepEqual(result, y.right(17))
assert.equal(attempts, 2)
assert.equal(tickets.size, 1)
`,
  failedFlush: `
${checked(concurrency('const receipt = await retry('), 'RetryResult', 'typeof receipt')}
assert.equal(writes, 1)
assert.deepEqual(receipt, y.left(y.suppressed({_tag:'Busy'}, [{_tag:'Flush'}])))
`,
  asyncFork: `
${concurrency('const edition = await retry(')}
assert.equal(copies, 1)
assert.deepEqual(edition, y.left(y.suppressed({_tag:'Busy'}, [y.rejected({_tag:'Jam'})])))
`,
  childOwnership: `
${checked(snippets('docs/architecture.md')('const job = parent.fork'), 'Answer', 'typeof answer')}
type DirectJam = Check<Same<Extract<y.InferE<typeof answer>,{_tag:'Jammed'}>,never>>
assert.deepEqual(answer,y.right(2))
`,
  finalSpawn: `
${checked(snippets('docs/architecture.md')('const evening = await scoped'), 'Evening', 'typeof evening')}
assert.deepEqual(evening, y.left({_tag:'Expired'}))
`,
  nativeOwnership: `
import { acquire, attempt, scoped, either } from '@big-time/yeet'
const events: string[] = []
function openFile() {
  return {
    read: () => 'evening',
    async [Symbol.asyncDispose]() { events.push('close file') },
  }
}
function openIndex(file: ReturnType<typeof openFile>) {
  return {
    read: file.read,
    [Symbol.dispose]() { events.push('close index') },
  }
}
${snippets('docs/architecture.md')('async function* readEdition(')}
${snippets('docs/architecture.md')('async function* assemble(')}
assert.deepEqual(await either(readEdition), y.right('evening'))
assert.deepEqual(events, ['close file'])
events.length = 0
const result = await scoped(async function* () {
  const index = yield* assemble()
  events.push(index.read())
})
assert.deepEqual(result, y.right(undefined))
assert.deepEqual(events, ['evening','close index','close file'])
`,
  importLifetime: `
${snippets('docs/recipes.md')('function importClaims')}
const expected = ['read A', 'post A', 'read B', 'stop reading', 'close ledger']
assert.deepEqual(events, expected)
assert.ok(result._tag === 'Left' && result.error._tag === 'InvalidInput')
assert.deepEqual(result.error.issues[0]?.path, ['cents'])
${snippets('docs/recipes.md')('const run = await schedule')}
assert.ok(run._tag === 'Right' && run.value.snapshot)
assert.deepEqual(run.value.outcome, result)
assert.deepEqual(events, expected)
assert.equal(explain(run.value.snapshot).roots[0]?.releases.length,1)
assert.deepEqual(run.value.snapshot.pending,[])
events.length = 0
const broken = resource(() => ({
  post(id: string) { events.push('post ' + id) },
  [Symbol.dispose]() { events.push('close ledger'); throw 'jam' },
}))
const again = await schedule(async ({ signal }) => importClaims(signal, broken),
  {replay: {decisions: run.value.decisions}, trace: true})
assert.ok(again._tag === 'Right' && again.value.snapshot)
assert.deepEqual(again.value.outcome, y.left(y.suppressed(result.error, [y.rejected('jam')])))
assert.deepEqual(events, expected)
assert.equal(explain(again.value.snapshot).roots[0]?.failedReleases.length,1)
`,
  monitoredPress: `
const watched = new Set<string>()
const live = new Set<string>()
function open(site: string) { assert.ok(watched.has(site)); live.add(site); return site }
function close(site: string) { assert.ok(live.delete(site)); return y.right(undefined) }
function watch(site: string, child: AbortSignal) {
  child.throwIfAborted()
  watched.add(site)
  return y.right(undefined)
}
${snippets('docs/nightmare-press.md')('function pressAt')}
${snippets('docs/nightmare-press.md')('function* publicationKey')}
const edition = await y.scoped(() => publicationKey('edition'))
assert.deepEqual(edition, y.right('evening'))
assert.equal(live.size,0)
const result = await y.scoped(async function* () {
  const site = yield* publicationKey('lease')
  assert.deepEqual([...live],[site])
  return site
})
assert.ok(resultsAPI.isRight(result))
assert.equal(live.size,0)
`,
  recoveredReader: `
${edition('async function* read(')}
type Missing = { readonly _tag: 'Missing' }
type Failure = y.InferE<typeof reader>
type Direct = Check<Same<Extract<Failure, Missing>, never>>
type Primary = Check<Same<Extract<Extract<Failure, y.Suppressed>['error'], Missing>, Missing>>
assert.deepEqual(reader, right('guest'))
`,
  firstResource: `
${checked(concurrency('const database = resource.first'), 'Report', 'typeof report')}
assert.ok(resultsAPI.isRight(report))
assert.match(report.value,/^(east|west) [(]1 open[)]$/)
assert.equal(live.size,0)
`,
  sharedResources: `
${checked(concurrency('const entrances = resource'), 'Tickets', 'typeof tickets')}
assert.deepEqual(tickets,y.right([1,2]))
assert.equal(events[0],'load')
assert.equal(events.at(-1),'unload')
assert.deepEqual(events.slice(1,-1).sort(),['close east','close west'])
`,
  resources: `
${checked(concurrency('const transaction = resource'), 'Posted', 'typeof posted')}
assert.deepEqual(posted,y.left(y.cleanupFailed([{_tag:'RollbackFailed'}])))
assert.deepEqual(events,['ledger','rollback','disconnect'])
`,
  virtualTime: `
${checked(testing('async function reserve('), 'ReserveResult', 'ReturnType<typeof reserve>')}
assert.ok(report._tag==='Left' && report.error._tag==='Violation')
assert.deepEqual(report.error.error,{_tag:'Timeout',ms:30})
const incident = await schedule(reserve, {replay: report.error, trace:true})
assert.ok(incident._tag==='Right')
assert.equal(incident.value.snapshot?.at,30)
assert.match(incident.value.timeline,/backoff timer#1 at 20ms/)
`,
  shrinking: `
${checked(testing('async function batch('), 'BatchResult', 'ReturnType<typeof batch>')}
assert.ok(checked._tag==='Left' && checked.error._tag==='Violation')
const {input,original}=checked.error
assert.ok(original && original.input > input)
assert.deepEqual((await schedule(batch,{replay:checked.error}))._tag,'Right')
assert.deepEqual(checked.error.outcome,checked.error.error._tag==='OutOfOrder' ? checked.error.error.order : [])
`,
  sharedTicketRoll: `
let opened = 0
let closed = 0
async function loadRoll() { opened++; return {next:1} }
function unload(paper:{next:number}) {
  assert.equal(paper.next,3)
  closed++
  return y.right(undefined)
}
async function printTicket(_name:string, number:number) { return y.right(number) }
${snippets('docs/nightmare-museum.md')('const roll = resource')}
type Sales = Check<Same<y.InferA<typeof sales>, {east:number;west:number}>>
assert.deepEqual(sales,y.right({east:1,west:2}))
assert.equal(opened,1)
assert.equal(closed,1)
`,
  release011: `
${snippets('docs/releases/v0.11.0.md')('async function ledger')}
assert.ok(report._tag === 'Left' && report.error._tag === 'Violation')
assert.equal(report.error.runs,2)
assert.deepEqual(report.error.error, {_tag:'LostUpdate',posted:1})
const repeated = await schedule(ledger,{replay: report.error.replay})
assert.ok(repeated._tag === 'Right')
assert.equal(repeated.value.outcome,1)
`,
  separateTills: `
${testing('const tills =')}
assert.ok(tills._tag === 'Left' && tills.error._tag === 'Violation')
type SavedRoll = Check<Same<typeof tills.error.input,{next:number}>>
assert.deepEqual(roll, {next:0})
assert.deepEqual(tills.error.input, {next:0})
assert.deepEqual(tills.error.outcome, {number:1})
assert.deepEqual(tills.error.error,{_tag:'Changed:number',actual:{number:0}})
`,
  printerOrder: `
${testing('function inspect(westFirst')}
assert.deepEqual(verdict, y.right({ runs: 4 }))
type Printer = Check<Same<Awaited<ReturnType<ReturnType<typeof inspect>>>['east'], y.Right<1> | y.Left<'Jam'>>>
`,
  scheduling: `
${checked(testing('async function counter'), 'CounterResult', 'ReturnType<typeof counter>')}
assert.ok(report._tag === 'Left' && report.error._tag === 'Violation')
assert.equal(report.error.runs,2)
assert.deepEqual(report.error.error,{_tag:'LostUpdate',total:1})
const repeated = await schedule(counter,{replay: report.error.replay,trace:true})
assert.ok(repeated._tag === 'Right')
assert.deepEqual(repeated.value.outcome,y.right(1))
assert.match(repeated.value.timeline,/choose B read#1/)
assert.match(repeated.value.timeline,/forkAll/)
${checked(testing('async function repaired('), 'RepairedResult', 'ReturnType<typeof repaired>')}
assert.ok(comparison._tag === 'Left' && comparison.error._tag === 'Violation')
assert.deepEqual(comparison.error.outcome.total,y.right(1))
assert.deepEqual(comparison.error.error,{_tag:'Changed:total',actual:{total:y.right(2)}})
assert.ok(comparison.error.contrast?.passing)
const summary = formatFailure(comparison.error)
type Summary = Check<Same<typeof summary,string>>
assert.equal(summary, ${JSON.stringify(snippets('docs/testing.md', 'text')('Changed:total').trimEnd())})
`,
  failureReport: `
${snippets('docs/diagnostics.md')('const report = inspectFailure(')}
type Summary = Check<Same<typeof report, import('@big-time/yeet/diagnostics').FailureReport>>
assert.deepEqual(JSON.parse(record), ${snippets('docs/diagnostics.md', 'json')('LedgerStuck')})
`,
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
import type {InvalidInput} from '@big-time/yeet/schema'
type AccountNotFound = { readonly _tag: 'AccountNotFound'; readonly id: string }
type ReviewRequired = { readonly _tag: 'ReviewRequired'; readonly id: string }
${checked(readme('function reimburse'), 'Reimbursement', 'ReturnType<typeof reimburse>')}
${checked(readme('function findAccount'), 'Decision', 'typeof decision')}
${checked(readme('function receipt'), 'ReceiptText', 'ReturnType<typeof receipt>')}
${checked(readme('function approve'), 'Policy', 'ReturnType<typeof approve>')}
${checked(readme('function postBatch'), 'Batch', 'ReturnType<typeof postBatch>')}
${readme('function postWithReplicas')}
const live = new Set<string>()
function connect(name: string): Connect {
  return async () => {
    live.add(name)
    return {
      async post() { assert.deepEqual([...live],[name]) },
      async close() { live.delete(name) },
    }
  }
}
const routed = await postWithReplicas(new AbortController().signal,
  (async function*(){ yield {id:'A', cents:12} })(), connect('east'), connect('west'))
type Routed = Check<Same<typeof routed, Exit<ReviewRequired | Rejected | y.AllFailed<[y.ExitError, y.ExitError]>, number>>>
assert.deepEqual(routed, y.right(1))
assert.equal(live.size, 0)
assert.deepEqual(decision, y.right('Paid 1200 cents to Finance'))
const valid = {id:'A17', cents:1200}
assert.equal(await receipt(valid), 'Paid 1200 cents to Finance')
const missing = {id:'B', cents:3}
let lookups = 0
const get = accounts.get.bind(accounts)
accounts.get = id => { lookups++; return get(id) }
bank.pay = () => { throw 'offline' }
const invalid = await reimburse({...missing, cents:0})
assert.ok(invalid._tag === 'Left' && invalid.error._tag === 'InvalidInput')
assert.deepEqual(invalid.error.issues[0]?.path, ['cents'])
assert.equal(lookups,0)
assert.deepEqual(await reimburse(missing), y.left({_tag:'AccountNotFound',id:'B'}))
assert.equal(await receipt(missing), 'Add an account for claim B')
assert.equal(await receipt(valid), 'Payment failed unexpectedly')
bank.pay = async () => { throw 'offline' }
assert.deepEqual(await reimburse(valid), y.left({_tag:'Rejected',cause:'offline'}))
const claims = [{id:'A', cents:50_000}, {id:'B', cents:50_001}, valid]
${compose('claims.values().map(approve)')}
type Errors = Check<Same<typeof errors, (ReviewRequired | Rejected|y.CleanupFailed<Rejected>)[]>>
assert.deepEqual(values, [50_000,1200])
assert.deepEqual(errors, [{_tag:'ReviewRequired',id:'B'}])
const posted: string[] = []
const result = await postBatch(new AbortController().signal, (async function*(){yield claims[0]!})(), async () => ({
  async post(id) { posted.push(id) },
  async close() { posted.push('closed') },
}))
assert.deepEqual(result, y.right(1))
assert.deepEqual(posted, ['A','closed'])
const failed = await postBatch(new AbortController().signal, (async function*(){yield claims[1]!})(), async () => ({
  async post(id) { posted.push(id) },
  async close() { throw 'close failed' },
}))
assert.deepEqual(failed, y.left({
  _tag:'Suppressed', error:{_tag:'ReviewRequired',id:'B'},
  suppressed:[{cause:{_tag:'Rejected',cause:'close failed'}}],
}))
assert.deepEqual(posted, ['A','closed'])
if (invalid._tag === 'Left') {
  // @ts-expect-error a failure has no success payload
  invalid.value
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
  asyncRecovery: `
${checked(compose('primary: Promise<Either<Missing'), 'Lookup', 'ReturnType<typeof lookup>')}
const missed = Promise.resolve(y.left({_tag:'Missing',id:7}))
assert.deepEqual(await lookup(missed,async id=>y.right(String(id))),y.right('7'))
assert.deepEqual(await lookup(missed,async ()=>y.left({_tag:'Offline'})),y.left({_tag:'Offline'}))
`,
  schema: `
import type {Either} from '@big-time/yeet'
import type {InvalidInput} from '@big-time/yeet/schema'
${checked(compose('const ticketSchema'), 'TicketResult', 'typeof ticket')}
${checked(compose('function fare'), 'Fare', 'ReturnType<typeof fare>')}
assert.deepEqual(ticket, y.right({id:'17',cents:1201}))
assert.equal(resultsAPI.eitherTag(await fare(null)), 'InvalidInput')
`,
  checks: `
${checked(compose('function authorizePayment'), 'Payment', 'typeof payment')}
assert.deepEqual(payment, y.left({_tag:'ChecksFailed',errors:['MissingAccount','Unsigned']}))
assert.deepEqual(authorizePayment(y.right({available:500}), false, 700),y.left({_tag:'ChecksFailed',errors:['OverBudget','Unsigned']}))
assert.deepEqual(authorizePayment(y.right({available:700}), true, 700), y.right(700))
`,
  checkedRelease: `
${checked(compose('const review = validate'), 'Receipt', 'typeof receipt')}
assert.deepEqual(review, left(y.suppressed({_tag:'ChecksFailed',errors:[y.cleanupFailed(['Jam']),'Unsigned']},['Jam'])))
assert.deepEqual(decision, left(y.suppressed('Busy', ['Jam'])))
const ordinary = validate(function* (check) {
  yield* check(left('Jam'))
  yield* check(left('Unsigned'))
})
assert.deepEqual(ordinary,left({_tag:'ChecksFailed',errors:['Jam','Unsigned']}))
assert.deepEqual(all([left('Busy'), ordinary]), left('Busy'))
`,
  guard: `
${compose('function filedBy')}
type Clerk = Check<Same<y.InferA<ReturnType<typeof filedBy>>, string>>
assert.deepEqual(filedBy({status:'signed',clerk:'Ada'}), y.right('Ada'))
assert.equal(resultsAPI.eitherTag(filedBy({status:'draft'})), 'Unsigned')
// @ts-expect-error signed receipts require the clerk
if (false) filedBy({status:'signed'})
`,
  attempt: `
import type {Either} from '@big-time/yeet'
type User = {id:string}
${compose('function lookup(id: string')}
assert.equal(resultsAPI.eitherTag(await lookup('a', async () => { throw 'offline' })), 'UserUnavailable')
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
  iteratorClose: `
${compose('const receipt = firstOf(function*')}
assert.deepEqual(receipt,left(y.suppressed({_tag:'AllFailed',errors:[y.cleanupFailed([y.rejected('Jam')])]},[y.rejected('Jam')])))
assert.deepEqual(batch, left(y.suppressed('Busy',[y.rejected('Jam')])))
`,
  partitionRelease: `
${checked(compose('const parts = collect([right(7)'), 'Receipt', 'typeof receipt')}
assert.deepEqual(parts.values, [7])
assert.deepEqual(parts.failures.map(f => f.error), ['Jam',y.cleanupFailed(['Jam'])])
assert.equal(parts.failures[1], receipt)
assert.deepEqual(decision, left(y.suppressed('Busy', ['Jam'])))
`,
  fallbackRelease: `
${checked(compose('const cached = right(7)'), 'Receipt', 'typeof receipt')}
assert.deepEqual(miss, right(7))
assert.deepEqual(jam, left(y.cleanupFailed(['Jam'])))
assert.deepEqual(exhausted, left(y.suppressed({_tag:'AllFailed',errors:[y.cleanupFailed(['Jam'])]},['Jam'])))
assert.deepEqual(batch, left(y.suppressed('Busy', ['Jam'])))
`,
  batchOrigin: `
${checked(compose('const plain = all([check'), 'Plain', 'typeof plain')}
type Broad = y.InferE<ReturnType<typeof forward>>
type HasCleanup = Check<Same<Extract<Broad, y.Suppressed>, y.Suppressed<'Busy'|'Flush'|Rejected, 'Flush'>>>
assert.equal(plain, check)
assert.equal(forward(refusal), check)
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
${compose('await collect')}
assert.deepEqual(packet,y.right([{id}, {allowed:true}]))
assert.deepEqual(values, [{id}])
assert.deepEqual(errors, [])
`,
  ownedLease: `
${checked(concurrency('async function* openLease'), 'LeaseResult', 'typeof result')}
import type { Resource } from '@big-time/yeet'
${checked(concurrency('function press(watch'), 'Press', 'ReturnType<typeof press>')}
assert.deepEqual(result, y.left(y.cleanupFailed([{_tag:'Jammed'}])))
const lease = press(async () => y.right(undefined))
const opened = await scoped(async function* () {
  return yield* lease
})
type Jam = {readonly _tag: 'Jammed'}
type LeaseExit = Check<Same<typeof opened, Exit<'Expired', 'east', Jam>>>
assert.deepEqual(opened, result)
`,
  releaseFailure: `
${checked(concurrency('const saved = await scoped'), 'Saved', 'typeof saved')}
assert.deepEqual(saved,y.left(y.cleanupFailed([{_tag:'FlushFailed',id:7}])))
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
  cancelWait: `
${checked(concurrency('function afterDelay'), 'Delay', 'ReturnType<typeof afterDelay>')}
const parent = new AbortController()
const pending = afterDelay(parent.signal)
parent.abort('closed')
assert.deepEqual(await pending, y.left(y.aborted('closed')))
`,
  consumeRows: `
import type {Either, Aborted} from '@big-time/yeet'
import type {InvalidInput} from '@big-time/yeet/schema'
import type {DrainError,StreamError} from '@big-time/yeet/stream'
${checked(stream('function importClaims'), 'ImportResult', 'ReturnType<typeof importClaims>')}
const rows = [{id:'first', cents:12}, {id:'bad'}, {id:'last', cents:10}]
const source = new Response(rows.map(row=>JSON.stringify(row)).join('\\n'))
const result = await importClaims(source, new AbortController().signal)
assert.equal(resultsAPI.eitherTag(result), 'InvalidInput')
assert.deepEqual([...ledger],[['first',12]])
`,
  stream: `
import type { StreamError, ParseError } from '@big-time/yeet/stream'
import type { InvalidInput } from '@big-time/yeet/schema'
${stream('function readClaims')}
const feed = await readClaims(new Response('bad\\n42\\n{"cents":12}\\n'),new AbortController().signal)
assert.deepEqual(feed,y.right({cents:12,skipped:2}))
type Errors = y.InferE<ReturnType<typeof readClaims>>
type Direct = Check<Same<Exclude<Errors,y.Aborted|y.Rejected|y.Suppressed|y.CleanupFailed>, Exclude<StreamError, ParseError|y.Suppressed|y.CleanupFailed>>>
type Primary = Extract<Errors,y.Suppressed>['error']
type StillVisible = Check<Same<Extract<Primary,ParseError|InvalidInput>,ParseError|InvalidInput>>
const oversized = await readClaims(new Response('x'.repeat(1_000_001)), new AbortController().signal)
assert.equal(resultsAPI.eitherTag(oversized),'StreamTooLarge')
`,
  serialization: `
import type {Either} from '@big-time/yeet'
import type {InvalidInput} from '@big-time/yeet/schema'
const input: unknown = JSON.parse(JSON.stringify(y.right({id:'17',email:'a@example.org'})))
${schemas('const ApiError = z.object')}
${checked(schemas('const decoded = await parse'), 'Decoded', 'typeof decoded')}
assert.deepEqual(decoded,y.right(y.left({code:'Denied',message:'Ask the account owner'})))
assert.equal(resultsAPI.eitherTag(await parse(HydratedUserResult,{_tag:'Left',error:{code:'Denied'}})), 'InvalidInput')
${schemas('const parsed = await SerializedUserResult')}
${schemas('if (parsed.issues')}
${schemas('if (hydrated.issues')}
${schemas('const SerializedUserExit')}
assert.ok(hydrated.issues === undefined && hydrated.value instanceof resultsAPI.Right)
`,
  release: `
import type {Either} from '@big-time/yeet'
import {z} from 'zod'
import type { InvalidInput } from '@big-time/yeet/schema'
const claimSchema = z.object({ id:z.string(), cents:z.string().transform(Number).pipe(z.int().positive()) })
type Receipt = {id:string}
type Declined = {_tag:'Declined'}
const bank = {async pay(claim:z.output<typeof claimSchema>):Promise<y.Either<Declined,Receipt>> {return y.right({id:claim.id})}}
${checked(release('function reimburse'), 'Payment', 'Promise<Awaited<ReturnType<typeof reimburse>>>')}
assert.deepEqual(await reimburse({id:'r',cents:'1201'}),y.right({id:'r'}))
`,
}

// Type-check the examples as shipped, including declarations in shared chunks.
// Each snippet has its own module. Only public package imports are supplied.
function checkDeclarationExamples(cwd: string) {
  const dist = join(root, 'dist')
  const imports = `
import { type Either, type ScopeTask, type ForkEachTask, aborted, acquire, spawn, all, attempt, capture, cleanupFailed, collect,
  deadline, either, ensure, firstOf, isEither, left, match, recover, rejected,
  resource, retry, right, scoped, suppressed, validate } from '@big-time/yeet'
import { Left, Right, fromJSON, isLeft, isRight, isSerializedEither, eitherTag } from '@big-time/yeet/result'
import { parse, serializedEitherSchema, eitherSchema, exitSchema, serializedExitSchema, exitErrorSchema } from '@big-time/yeet/schema'
import { bytes, chunks, collectText, consume, json, lines, ndjson, sse, text } from '@big-time/yeet/stream'
import { named, createTrace, formatTrace, explain } from '@big-time/yeet/diagnostics'
import { schedule, checkSchedules, compareSchedules, formatFailure } from '@big-time/yeet/testing'
`
  let count = 0
  for (const file of readdirSync(dist, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.d.mts')) continue
    const source = readFileSync(join(dist, file), 'utf8')
    for (const tag of source.matchAll(/^ *\* @example\b/gm)) {
      const line = source.slice(0, tag.index).split('\n').length
      const comment = source.slice(tag.index, source.indexOf('*/', tag.index))
      const match = /```ts\r?\n([\s\S]*?)\r?\n *\* ```/.exec(comment)
      if (!match)
        throw new Error(`${file}:${line} expected a fenced TypeScript example`)
      const code = match[1]!.replace(/^ *\* ?/gm, '')
      writeFileSync(
        join(cwd, `${file.replaceAll(/[\\/]/g, '-')}-${line}.mts`),
        imports + code,
      )
      count++
    }
  }
  if (!count)
    throw new Error('No TSDoc examples found in the published declarations')
  return count
}

const cwd = mkdtempSync(join(root, '.yeet-docs-'))
try {
  const count = checkDeclarationExamples(cwd)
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
  console.log(
    `${count} TSDoc examples and ${contracts} displayed result types checked`,
  )
  for (const runtime of ['node', 'bun']) {
    for (const file of Object.keys(examples)) run(runtime, [`${file}.mts`])
    console.log(
      `${Object.keys(examples).length} documentation scenarios passed on ${runtime}`,
    )
  }
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
