import {
  acquire,
  spawn,
  all,
  collect,
  firstOf,
  validate,
  ensure,
  deadline,
  retry,
  resource,
  scoped,
  type ChecksFailed,
  type Suppressed,
  type CleanupFailed,
  type AllFailed,
  type Either,
  type DelegablePromise,
  type Exit,
  type Child,
  type Fork,
  type Resource,
  type Rejected,
  type Timeout,
} from '@big-time/yeet'
import {
  createTrace,
  formatTrace,
  named,
  explain,
} from '@big-time/yeet/diagnostics'
import {
  capture,
  attempt,
  recover,
  either,
  match,
  left,
  right,
  type InferA,
  type InferE,
} from '@big-time/yeet/flow'
import { Left, Right, fromJSON, isLeft, isRight } from '@big-time/yeet/result'
import {
  parse,
  eitherSchema,
  exitSchema,
  type StandardSchemaV1,
} from '@big-time/yeet/schema'
import {
  bytes,
  collectText,
  consume,
  type DrainError,
} from '@big-time/yeet/stream'
import {
  checkSchedules,
  compareSchedules,
  formatFailure,
  schedule,
  type Controls,
} from '@big-time/yeet/testing'
import plugin, { type YeetBailout } from '@big-time/yeet/unplugin'
import bun from '@big-time/yeet/unplugin/bun'
import esbuild from '@big-time/yeet/unplugin/esbuild'
import rollup from '@big-time/yeet/unplugin/rollup'
import rspack from '@big-time/yeet/unplugin/rspack'
import vite from '@big-time/yeet/unplugin/vite'
import webpack from '@big-time/yeet/unplugin/webpack'

import * as library from './library.mjs'

const assert = (ok: boolean) => {
  if (!ok) throw new Error('Packed consumer assertion failed')
}

const flushed = await scoped(async function* () {
  return yield* acquire(() => right(7), {
    release: async (id) => left({ _tag: 'FlushFailed', id }),
  })
})
assert(
  flushed._tag === 'Left' &&
    flushed.error._tag === 'CleanupFailed' &&
    flushed.error.failures[0].cause._tag === 'FlushFailed' &&
    Object.is(flushed.error.failures[0].cause.id, 7),
)

const releaseSchema: StandardSchemaV1<unknown, 'FlushFailed'> = {
  '~standard': {
    version: 1,
    vendor: 'consumer',
    validate: (value) =>
      value === 'FlushFailed'
        ? { value }
        : { issues: [{ message: 'Expected a flush failure' }] },
  },
}
const wire = exitSchema({ release: releaseSchema })
const direct = await parse(
  wire,
  left({
    _tag: 'CleanupFailed',
    failures: [{ cause: 'FlushFailed' }],
  }).toJSON(),
)
const suppressed = await parse(
  wire,
  left({
    _tag: 'Suppressed',
    error: { _tag: 'Aborted', reason: 'closed' },
    suppressed: [{ cause: 'FlushFailed' }],
  }).toJSON(),
)
if (
  !isRight(direct) ||
  !isLeft(direct.value) ||
  direct.value.error._tag !== 'CleanupFailed' ||
  direct.value.error.failures[0].cause !== 'FlushFailed' ||
  !isRight(suppressed) ||
  !isLeft(suppressed.value) ||
  suppressed.value.error._tag !== 'Suppressed'
)
  throw new Error('Expected typed release errors')
assert(
  suppressed.value.error.error._tag === 'Aborted' &&
    suppressed.value.error.suppressed[0].cause === 'FlushFailed',
)

const trace = createTrace({ capacity: 4 })
const traced = await scoped(trace.signal, async function* (owner) {
  return yield* owner.fork(
    named('lookup', (child) => right(child.aborted ? 0 : 42)),
  )
})
assert(isRight(traced) && traced.value === 42)
assert(formatTrace(trace.snapshot()).includes('fork success'))
assert(explain(trace.snapshot()).roots[0]?.outcome === 'success')
assert(trace.snapshot().events.some((event) => event.label === 'lookup'))
assert(trace.snapshot().dropped === 2 && trace.pending().length === 0)
for (const operation of trace.pending()) {
  if (operation.kind === 'broadcast.consumer') {
    const label: string = operation.name
    const lag: number = operation.lag
    assert(label.length > 0 && lag >= 0)
  }
}

const miss = capture(left('Missing'))
const hit = capture(right(42))
assert(isLeft(miss) && miss instanceof Left)
assert(isRight(hit) && hit instanceof Right && Object.is(hit.value, 42))
assert(fromJSON(hit.toJSON()) instanceof Right)
const read = (ok = true) => (ok ? hit : miss)
const branches = [miss, hit]
const successes = branches.filter((item) => item._tag === 'Right')
const failures = branches.filter((item) => item._tag === 'Left')
assert(successes.length === 1 && successes[0] === hit)
assert(failures.length === 1 && failures[0] === miss)
const flow = either(function* () {
  return yield* read()
})
const group = await scoped((signal) =>
  signal.forkAll([() => read(), () => right(true)]),
)
async function runGroup(mode: 'forkAll' | 'forkFirst' | 'forkRace') {
  return scoped(async function* (signal) {
    return yield* signal[mode]([() => right(1), () => right('x')] as const)
  })
}
const dynamic = await runGroup('forkAll')
assert(isRight(dynamic) && Array.isArray(dynamic.value))
const jobs: Promise<Either<never, number>>[] = []
const empty = all(jobs)
assert(isRight(await empty))
const batch = all([read, () => right(true)])
const limited = deadline({ ms: 5000 }, async function* () {
  return yield* read()
})
assert(
  isRight(flow) && isRight(group) && isRight(batch) && isRight(await limited),
)

const operation = parse(eitherSchema(), miss.toJSON())
const parsed = await operation
const delegated = await either(async function* () {
  return { decoded: yield* operation }
})
assert(
  match(delegated, {
    Right: ({ decoded }) => decoded instanceof Left,
    InvalidInput: () => false,
    Rejected: () => false,
  }),
)
// Waiting for the second task still needs a typed signal even when the
// caller only takes the first value.
async function stamp(signal: AbortSignal) {
  signal.throwIfAborted()
  return right(undefined)
}
const deskReads = scoped(async function* (owner) {
  const jobs = owner.forkEach(
    [7],
    { concurrency: 1 },
    async function* (id, worker) {
      const [available] = yield* worker.forkAll([
        (child) =>
          child.forkFirst([() => left('missing'), () => right(id)]).join(),
        (child) => stamp(child),
      ])
      return available
    },
  )
  for await (const { result } of jobs) return yield* result
  return yield* left('Empty')
})
export type InferredDesk = Check<Same<InferA<typeof deskReads>, number>>
const readResult = await deskReads
assert(isRight(readResult) && readResult.value === 7)

const namedGroup = await scoped(async function* (owner) {
  return yield* owner.forkAll({
    value: (child) => right(child.aborted ? 0 : 42),
    name: async () => right('ok'),
  })
})
assert(
  isRight(namedGroup) &&
    Object.is(namedGroup.value.name, 'ok') &&
    namedGroup.value.value === 42,
)
const namedBatch = all({ id: right(42), valid: () => right(true) })
assert(
  isRight(namedBatch) &&
    Object.is(namedBatch.value.id, 42) &&
    Object.is(namedBatch.value.valid, true),
)
assert(isRight(parsed) && parsed.value instanceof Left)
const drain = await consume(
  (async function* () {
    yield 'chunk'
  })(),
  {
    each(chunk) {
      assert(chunk === 'chunk')
    },
  },
)
assert(isRight(drain))

for (const adapter of [vite, rollup, esbuild, webpack, rspack, bun]) {
  assert(typeof adapter === 'function')
}
const skipped: YeetBailout[] = []
const optimizer = plugin.vite({
  onBailout(event) {
    skipped.push(event)
  },
})
const observed = optimizer.transform.handler(
  "import {parse} from '@big-time/yeet/schema'; await parse(schema,input)",
  'schema.ts',
)
assert(observed?.code.includes('parse._observe') === true)
const output = optimizer.transform.handler(
  "import { either } from '@big-time/yeet/flow'; either(saved); either(function* () { return 1 })",
  'sample.ts',
)
assert(skipped.length === 1 && skipped[0]?.reason === 'generator')
assert(typeof output?.code === 'string' && !output.code.includes('function*'))

const asyncSource =
  "import { either, attempt } from '@big-time/yeet/flow'; either(async function* () { return yield* attempt(() => 1) })"
assert(optimizer.transform.handler(asyncSource, 'async.ts') === null)
assert(skipped.at(-1)?.reason === 'scheduling')
const experimental = plugin.vite({ experimentalAsync: true })
assert(
  experimental.transform
    .handler(asyncSource, 'async.ts')
    ?.code.includes('.step()'),
)

type Same<X, Y> = [X, Y] extends [Y, X] ? true : false
type Check<T extends true> = T
type Jam = { readonly _tag: 'Jam' }
type Edition = Exit<never, 1, Jam>
export type LibraryContracts = [
  Check<
    Same<
      typeof library.composite,
      Resource<'missing', { readonly print: () => 1 }, 'blocked' | Jam>
    >
  >,
  Check<Same<typeof library.race, Exit<never, 'east' | 'west'>>>,
  Check<Same<typeof library.edition, Edition>>,
  Check<Same<ReturnType<typeof library.publish>, DelegablePromise<Edition>>>,
  Check<Same<typeof library.plain, Exit<never, 42>>>,
]

// Drive the emitted generator and requests in a new scope. Both the literal
// success and the typed cleanup must survive the trip through declarations.
const forwarded = await scoped(async function* (office) {
  const job = await library.start(office)
  const fork: Fork<Edition> = job
  const child: Child<Edition> = fork
  const joined: DelegablePromise<Edition> = child.join()
  assert(!('then' in job) && joined === job.join())
  return yield* job
})
assert(isLeft(forwarded) && forwarded.error._tag === 'CleanupFailed')

// A plain refusal cannot stand in for a cleanup report.
export function checkOrigin(
  existing: Left<import('@big-time/yeet').CleanupFailed<Jam>>,
) {
  const ordinary: Either<Jam, number> = library.decline()
  // @ts-expect-error Release errors must stay in their envelope.
  const erased: Either<Jam, number> = existing
  return [ordinary, erased]
}

function checkOnly(): Either<'Offline', number> {
  return left('Offline')
}
const independent = library.plainBatch(checkOnly())
const relayed = library.relay(library.edition)
export type BatchContracts = [
  Check<
    Same<
      typeof independent,
      Either<'Offline' | Jam | Rejected, [never, number]>
    >
  >,
  Check<Same<typeof relayed, Either<InferE<Edition> | Rejected, { value: 1 }>>>,
  Check<
    Same<
      typeof relayed,
      import('@big-time/yeet/flow').Either<
        InferE<Edition> | Rejected,
        { value: 1 }
      >
    >
  >,
]
assert(relayed === library.edition)
assert(
  isLeft(library.forwardedBatch) &&
    library.forwardedBatch.error._tag === 'Suppressed',
)

const wireFailure = left({ _tag: 'Busy' })
const refusal = all([wireFailure, library.decline()])
export type Refusal = Check<
  Same<InferE<typeof refusal>, typeof wireFailure.error | Jam | Rejected>
>
assert(refusal === wireFailure)
const selected = all([wireFailure, library.edition])
const jam =
  isLeft(library.edition) &&
  library.edition.error._tag === 'CleanupFailed' &&
  library.edition.error.failures[0].cause
assert(
  isLeft(selected) &&
    selected.error._tag === 'Suppressed' &&
    selected.error.error._tag === 'Busy' &&
    selected.error.suppressed.some((e) => e.cause === jam),
)

// Compose the emitted synchronous generator again outside its package.
const rebuilt = resource(() => library.mixed(true))
export type Rebuilt = Check<Same<typeof rebuilt, typeof library.composite>>
const reopened = await scoped(async function* () {
  const printer = yield* rebuilt
  return printer.print()
})
assert(
  isLeft(reopened) &&
    typeof reopened.error === 'object' &&
    reopened.error._tag === 'CleanupFailed' &&
    reopened.error.failures.length === 2 &&
    reopened.error.failures.some(({ cause }) => cause === 'blocked') &&
    reopened.error.failures.some(
      ({ cause }) => typeof cause === 'object' && cause._tag === 'Jam',
    ),
)

const reprint = await scoped(async function* () {
  const id = yield* library.open()
  const job = yield* library.monitor()
  return [id, yield* library.print(), yield* job.join()] as const
})
export type Reprint = Check<
  Same<typeof reprint, Exit<never, readonly [42, 1, 1], Jam>>
>

assert(
  isLeft(library.edition) && library.edition.error._tag === 'CleanupFailed',
)
assert(isRight(library.plain))
assert(isLeft(reprint))

type BatchResult = Either<Rejected, number[]>
export type Contracts = [
  Check<Same<InferA<typeof direct>, Exit<never, unknown, 'FlushFailed'>>>,
  Check<Same<typeof empty, BatchResult | DelegablePromise<BatchResult>>>,
  Check<Same<InferA<typeof dynamic>, [1, 'x'] | 1 | 'x'>>,
  Check<
    Same<
      typeof flushed,
      Exit<never, 7, { readonly _tag: 'FlushFailed'; readonly id: 7 }>
    >
  >,
  Check<Same<typeof successes, import('@big-time/yeet').Right<42>[]>>,
  Check<Same<typeof failures, import('@big-time/yeet').Left<'Missing'>[]>>,
  Check<Same<Extract<keyof typeof hit, 'done' | 'next'>, never>>,
  Check<
    Same<
      Extract<
        keyof typeof import('@big-time/yeet'),
        | 'Left'
        | 'Right'
        | 'isLeft'
        | 'isRight'
        | 'fromJSON'
        | 'eitherTag'
        | 'isSerializedEither'
      >,
      never
    >
  >,
  Check<Same<typeof miss, Left<'Missing'>>>,
  Check<Same<typeof hit, Right<42>>>,
  Check<Same<typeof flow, Either<'Missing' | Rejected, 42>>>,
  Check<Same<InferA<typeof flow>, 42>>,
  Check<Same<InferE<typeof flow>, 'Missing' | Rejected>>,
  Check<Same<typeof group, Exit<'Missing', [42, true]>>>,
  Check<Same<typeof batch, Either<'Missing' | Rejected, [42, true]>>>,
  Check<Same<typeof limited, DelegablePromise<Exit<'Missing' | Timeout, 42>>>>,
  Check<Same<typeof drain, Either<DrainError, void>>>,
]

export function checkAnswerNames({ choose }: Controls) {
  // @ts-expect-error A named read needs at least one answer.
  void choose.at('desk', {})
  // @ts-expect-error Answer names must be strings.
  void choose.at('desk', { [Symbol.iterator]: true })
  const plain = choose.at('west', { ready: 'ok', jam: false })
  // @ts-expect-error Plain choices have no delegation protocol.
  void plain[Symbol.asyncIterator]()
  return plain
}
export type PlainChoice = Check<
  Same<ReturnType<typeof checkAnswerNames>, Promise<'ok' | false>>
>

const printers = await schedule(async ({ choose, signal }) => {
  const answer = choose.at('east', { ready: right(1), jam: left('Jam') })
  return scoped(signal, async function* () {
    return yield* answer
  })
})
export type Printer = Check<
  Same<InferA<typeof printers>['outcome'], Exit<'Jam', 1>>
>
assert(isRight(printers) && isRight(printers.value.outcome))

async function race({ gate }: Controls) {
  const order: string[] = []
  await Promise.all(
    ['a', 'b'].map(async (name) => {
      await gate(name)
      order.push(name)
    }),
  )
  return order
}
const compared = await compareSchedules(
  async (controls) => ({ order: await race(controls) }),
  async (controls) => ({ order: (await race(controls)).reverse() }),
)
if (
  compared._tag !== 'Left' ||
  compared.error._tag !== 'Violation' ||
  !('actual' in compared.error.error)
)
  throw new Error('Expected the reversed order to differ')
compared.error.error.actual.order satisfies string[]
assert(compared.error.error.index === 0)
assert(formatFailure(compared.error).includes('Changed:order'))
const checked = await checkSchedules(race, (order) =>
  order[0] === 'a' ? right(undefined) : left({ _tag: 'OutOfOrder', order }),
)
if (checked._tag !== 'Left' || checked.error._tag !== 'Violation')
  throw new Error('Expected the second schedule to fail')
checked.error.error._tag satisfies 'OutOfOrder'
assert(checked instanceof Left && checked.error.runs === 2)
const replayed = await schedule(race, {
  replay: checked.error.replay,
  trace: true,
})
assert(replayed instanceof Right && replayed.value.outcome.join() === 'b,a')

const local = await scoped(async function* (s) {
  const job = s.fork(async function* () {
    yield* acquire(() => 1, { release: () => left({ _tag: 'Jammed' }) })
    return 42
  })
  const joined: DelegablePromise<
    Exit<never, number, { readonly _tag: 'Jammed' }>
  > = job.join()
  assert(job.join() === joined)
  assert((await Promise.resolve(job)) === job)
  assert((await job.join()) === (await joined))
  const answer = await joined
  if (
    answer._tag === 'Left' &&
    answer.error._tag === 'CleanupFailed' &&
    answer.error.failures.every(({ cause }) => cause._tag === 'Jammed')
  )
    return 7
  return yield* answer
})
assert(isRight(local) && local.value === 7)

async function* readGuest(s: import('@big-time/yeet').ScopeSignal) {
  return yield* recover(s.fork(() => left({ _tag: 'Missing' })).join(), {
    Missing: () => right('guest'),
  })
}

const guests = await scoped(async function* () {
  const job = yield* spawn(readGuest)
  return [yield* job.join(), yield* resource(readGuest)] as const
})
type GuestFailure = InferE<typeof guests>
type MissingGuest = { _tag: 'Missing' }
export type GuestChecks = [
  Check<Same<Extract<GuestFailure, MissingGuest>, never>>,
  Check<
    Same<
      Extract<
        Extract<GuestFailure, import('@big-time/yeet').Suppressed>['error'],
        MissingGuest
      >,
      MissingGuest
    >
  >,
]
assert(isRight(guests) && guests.value.join() === 'guest,guest')

// Direct and composed dependencies keep identical success and error slots.
export function checkAcquisitionTypes() {
  const open = (): Either<'Busy', 42> => right(42 as const)
  const close = () => {}
  const typed = { release: (id: 42) => left({ _tag: 'FlushFailed', id }) }
  const plain = acquire(open, close)
  const checked = acquire(open, typed)
  const plainBuilder = resource(function* () {
    return yield* resource(open, close)
  })
  const typedBuilder = resource(function* () {
    return yield* resource(open, typed)
  })
  // @ts-expect-error delegate descriptions directly
  acquire(plainBuilder)
  type Cursor<T extends AsyncIterable<unknown>> = ReturnType<
    T[typeof Symbol.asyncIterator]
  >
  const samePlain: Check<
    Same<Cursor<typeof plain>, Cursor<typeof plainBuilder>>
  > = true
  const sameTyped: Check<
    Same<Cursor<typeof checked>, Cursor<typeof typedBuilder>>
  > = true
  return [samePlain, sameTyped]
}

const connection = resource(
  () => right(42),
  () => {},
)
const replica = resource.first([connection, connection]).shared()
const connected = await scoped(async function* () {
  return yield* replica
})
export type Connected = Check<Same<InferA<typeof connected>, 42>>
assert(isRight(connected) && Object.is(connected.value, 42))

const session = resource(function* () {
  const id = yield* connection
  return yield* resource(() => id, {
    release: (value) => left({ _tag: 'CloseFailed', value }),
  })
})
const closed = await scoped(async function* () {
  return yield* session
})
if (
  closed._tag !== 'Left' ||
  closed.error._tag !== 'CleanupFailed' ||
  closed.error.failures[0].cause._tag !== 'CloseFailed'
)
  throw new Error('Expected typed release failure')
closed.error.failures[0].cause.value satisfies number
assert(Object.is(closed.error.failures[0].cause.value, 42))

const sharedSession = session.shared()
const desks = resource({ east: sharedSession, west: sharedSession })
const sold = await scoped(async function* () {
  return yield* desks
})
export type DeskValues = Check<
  Same<InferA<typeof sold>, { east: 42; west: 42 }>
>
if (
  sold._tag !== 'Left' ||
  sold.error._tag !== 'CleanupFailed' ||
  sold.error.failures[0].cause._tag !== 'CloseFailed'
)
  throw new Error('Expected exactly one typed failure')
assert(Object.is(sold.error.failures[0].cause.value, 42))

async function chooseDesk(both: boolean) {
  return scoped(async function* () {
    return yield* both ? desks : connection
  })
}
const chosen = await chooseDesk(false)
export type Choice = Check<
  Same<InferA<typeof chosen>, 42 | { east: 42; west: 42 }>
>
assert(isRight(chosen) && chosen.value === 42)

let fareReads = 0
const busyDesk = left({ _tag: 'Busy', retryAfter: 0 })
const fare = await retry(
  () => (++fareReads === 1 ? busyDesk : Promise.resolve(right(700))),
  { attempts: 3, on: { Busy: (refusal) => refusal.retryAfter } },
)
export type Fare = Check<Same<typeof fare, Exit<typeof busyDesk.error, 700>>>
assert(fareReads === 2 && isRight(fare) && Object.is(fare.value, 700))

async function reserve({ signal, sleep, choose }: Controls, size: number) {
  const tick = Temporal.Duration.from({ milliseconds: 1 })
  return deadline(
    { signal, ms: Temporal.Duration.from({ milliseconds: 4 }) },
    (owner) =>
      retry(
        async (attempt) => {
          await sleep(tick, attempt)
          return choose(left({ _tag: 'Busy', delay: 1 }), right(size))
        },
        { signal: owner, attempts: 2, on: { Busy: ({ delay }) => delay } },
      ),
  )
}
const sampled = await checkSchedules(
  reserve,
  (result) =>
    result._tag === 'Left'
      ? left({ _tag: 'Failed', cause: result.error })
      : right(undefined),
  {
    seed: 0,
    shrink: true,
    maxFaults: 1,
    maxContrasts: 1,
    generate: () => 3,
    smaller: (size) => (size > 0 ? [size - 1] : []),
  },
)
if (sampled._tag !== 'Left' || sampled.error._tag !== 'Violation')
  throw new Error('Expected a minimized failure')
const failure = sampled.error
const passing = failure.contrast?.passing
if (!passing) throw new Error('Expected a passing retry')
export type ReplayContracts = [
  Check<Same<typeof failure.input, number>>,
  Check<Same<typeof passing.input, number>>,
  Check<Same<typeof passing.outcome, Awaited<ReturnType<typeof reserve>>>>,
  Check<Same<InferA<typeof passing.outcome>, number>>,
]
assert(
  failure.error.cause._tag === 'Busy' &&
    failure.input === 0 &&
    failure.original?.input === 3,
)
const failedRun = await schedule(reserve, { replay: failure, trace: true })
const passedRun = await schedule(reserve, { replay: passing, trace: true })
if (!isRight(failedRun) || !isRight(passedRun)) throw new Error('Replay failed')
assert(
  isLeft(failedRun.value.outcome) &&
    isRight(passedRun.value.outcome) &&
    passedRun.value.outcome.value === 0,
)
assert(passedRun.value.snapshot?.at === 3 && passedRun.value.maxFaults === 1)
const diff = formatTrace(failedRun.value, passedRun.value)
assert(
  diff.includes('- choose choice#2[0]') &&
    diff.includes('+ choose choice#2[1]'),
)

const missingAccount = (name: string | undefined) =>
  ensure(
    name,
    (x) => x != null,
    () => ({ _tag: 'Missing' }),
  )
const checks = validate(function* (check) {
  yield* check(missingAccount(undefined))
  return 42
})
assert(
  match(checks, {
    Right: () => false,
    ChecksFailed: ({ errors }) => errors[0]?._tag === 'Missing',
  }),
)
const ordinaryParts = library.partition(checkOnly())
const liveParts = library.partition(library.edition)
export type PartitionContracts = [
  Check<
    Same<typeof ordinaryParts.failures, (Left<'Offline'> | Left<Rejected>)[]>
  >,
  Check<
    Same<
      typeof liveParts.failures,
      (Extract<Edition, Left<unknown>> | Left<Rejected>)[]
    >
  >,
]
assert(liveParts.failures[0] === library.edition)
const partitionBatch = all([wireFailure, ...liveParts.failures])
assert(isLeft(partitionBatch) && partitionBatch.error._tag === 'Suppressed')
const ordinaryChecks = library.verify(checkOnly())
const forwardedChecks = library.verify(library.edition)
export type ValidationContracts = [
  Check<
    Same<
      typeof ordinaryChecks,
      Either<ChecksFailed<'Offline' | Rejected>, number>
    >
  >,
  Check<
    Same<
      typeof forwardedChecks,
      Either<
        | ChecksFailed<InferE<Edition>>
        | Suppressed<ChecksFailed<InferE<Edition>>, Jam | Rejected>,
        number
      >
    >
  >,
]
const checkedBatch = all([wireFailure, forwardedChecks])
assert(isLeft(checkedBatch) && checkedBatch.error._tag === 'Suppressed')
const exhausted = library.fallback(library.edition)
const ordinarySearch = library.fallback(checkOnly())
export type SearchContracts = [
  Check<
    Same<
      typeof ordinarySearch,
      Either<
        import('@big-time/yeet').AllFailed<('Offline' | Rejected)[]>,
        number
      >
    >
  >,
  Check<
    Same<
      typeof exhausted,
      Either<
        | import('@big-time/yeet').AllFailed<(InferE<Edition> | Rejected)[]>
        | CleanupFailed<Jam | Rejected>
        | Suppressed<AllFailed<InferE<Edition>[]>, Jam | Rejected>,
        1
      >
    >
  >,
]
const retained = all([wireFailure, exhausted])
assert(isLeft(retained) && retained.error._tag === 'Suppressed')
const closedSearch = library.searchRows(function* () {
  using _press = {
    [Symbol.dispose]() {
      throw 'close'
    },
  }
  yield right(7)
})
const closedBatch = all([wireFailure, closedSearch])
assert(isLeft(closedBatch) && closedBatch.error._tag === 'Suppressed')
const choices = firstOf(new Set([left('unavailable')]))
const outcomes: Iterable<Either<'Missing', number>> = [
  left('Missing'),
  right(3),
]
const found = firstOf(outcomes)
const partition = collect(outcomes)
const lazy = firstOf([0, 42].values().map((n) => (n ? right(n) : left('miss'))))
type Misses = AllFailed<('Missing' | Rejected | CleanupFailed<Rejected>)[]>
export type SequenceInference = [
  Check<
    Same<typeof found, Either<Misses | Suppressed<Misses, Rejected>, number>>
  >,
  Check<Same<InferA<typeof found>, number>>,
  Check<Same<InferE<typeof found>, Misses | Suppressed<Misses, Rejected>>>,
  Check<
    Same<
      typeof partition,
      import('@big-time/yeet').Collected<
        Either<'Missing', number> | Left<CleanupFailed<Rejected>>
      >
    >
  >,
  Check<Same<InferA<typeof lazy>, number>>,
]
assert(lazy._tag === 'Right' && lazy.value === 42)
assert(
  match(choices, {
    Right: () => false,
    AllFailed: ({ errors }) => errors[0] === 'unavailable',
    Suppressed: () => false,
  }),
)
const mapped = capture(Promise.reject<number>('offline'), () => ({
  _tag: 'Failed',
}))
export type AsyncInference = [
  Check<Same<InferA<typeof mapped>, number>>,
  Check<Same<InferE<typeof mapped>, { readonly _tag: 'Failed' } | Rejected>>,
]
assert((await mapped)._tag === 'Left')
const consumeGroup = await scoped(async function* (s) {
  return yield* s.broadcast(
    async function* () {
      yield 42
    },
    {
      async *read(rows) {
        const count = yield* acquire(
          () => 1,
          () => {},
        )
        for await (const n of rows) return n * count
        return yield* left({ _tag: 'Empty' })
      },
    },
    { maxLag: 1 },
  )
})
export type StreamInference = Check<
  Same<typeof consumeGroup, Exit<{ readonly _tag: 'Empty' }, { read: number }>>
>
assert(isRight(consumeGroup) && consumeGroup.value.read === 42)

// Type-only consumer probes, never invoked by the smoke test.
export function invalidCalls(start: () => Promise<Either<'Missing', number>>) {
  // @ts-expect-error a throw can produce a synchronous Left
  capture(start).then()
  // @ts-expect-error no promise may have started
  all([start]).then()
  // @ts-expect-error a partition can settle synchronously
  collect([start]).then()
  // @ts-expect-error use right(value) for arbitrary data
  capture(1)
  // @ts-expect-error a thunk must take no arguments
  capture((n: number) => n + 1)
  // @ts-expect-error a delegated error is a step, not an item source
  firstOf(left('bad'))
  // @ts-expect-error a successful step has a return slot but no items
  void collect(right(42))
  // @ts-expect-error the factory must produce a sequence
  firstOf(() => right(undefined))
  function* returnsValue() {
    yield left('bad')
    return right(3)
  }
  // @ts-expect-error a generator return cannot serve as a fallback
  firstOf(returnsValue())
  // @ts-expect-error a partition would silently discard the result
  void collect(returnsValue())
  // @ts-expect-error iterators of promises cannot be partitioned synchronously
  void collect(new Set([start()]))
  // @ts-expect-error a search cannot observe already-started promises safely
  firstOf([start()])
  // @ts-expect-error a raw delegated Left cannot be resumed safely
  validate(function* () {
    const value = yield* missingAccount(undefined)
    return value.trim()
  })
  // @ts-expect-error return ordinary data, accumulate outcomes through check
  validate(function* (check) {
    yield* check(right(1))
    return left('bad')
  })
}

export async function invalidConsumer(
  signal: import('@big-time/yeet').ScopeSignal,
) {
  return signal.broadcast(
    async function* () {
      yield 1
    },
    {
      // @ts-expect-error a generator consumer delegates outcomes, not raw items
      async *read(rows) {
        for await (const n of rows) yield n
      },
    },
    { maxLag: 1 },
  )
}

export function invalidSequences(s: import('@big-time/yeet').ScopeSignal) {
  type Stamp = { serial: number }
  async function* desk() {
    const stamp: Stamp = yield 'passport'
    return stamp
  }
  async function* office() {
    return yield* desk()
  }
  function* pages() {
    const stamp: Stamp = yield right(1)
    yield right(stamp.serial)
  }
  // @ts-expect-error a callback success does not resume the desk with a stamp
  void consume(office(), { each: () => right({ serial: 7 }) })
  // @ts-expect-error a text reader cannot supply a stamp
  void collectText(office())
  // @ts-expect-error byte readers do not reply to the source
  void bytes(office())
  // @ts-expect-error worker results go to the caller
  s.forkEach(office(), { concurrency: 1 }, () => right({ serial: 7 }))
  // @ts-expect-error the same holds for synchronous sources
  s.forkEach(pages(), { concurrency: 1 }, () => right({ serial: 7 }))
  // @ts-expect-error selection pulls without replying
  s.select({ book: office })
  // @ts-expect-error a broadcast source cannot require a reply
  void s.broadcast(office, { read: () => 1 }, { maxLag: 1 })
  // @ts-expect-error a partition does not reply
  collect(pages())
  // @ts-expect-error a lazy search does not reply
  firstOf(pages)

  async function* twoDesks() {
    const serial: number = yield 'passport'
    const currency: string = yield 'invoice'
    return { serial, currency }
  }
  // @ts-expect-error even when the inferred intersection is never
  void consume(twoDesks(), { each() {} })

  async function* optional() {
    const stamp: Stamp | undefined = yield 'passport'
    return stamp
  }
  void consume(optional(), { each() {} })

  // Native yield* forwards owned requests even through an extracted helper.
  async function* lease() {
    return yield* acquire(
      () => 42,
      () => {},
    )
  }
  async function* mixed() {
    yield 1
    yield* spawn(() => right(2))
  }
  void scoped(lease)
  // @ts-expect-error a drain cannot resume an acquisition
  void consume<unknown>(lease(), { each() {} })
  // @ts-expect-error publishing an ordinary item does not make spawn safe
  void consume(mixed(), { each() {} })
  // @ts-expect-error selection cannot supply an acquired handle
  s.select({ lease })
  // @ts-expect-error worker results cannot resume a suspended source
  s.forkEach(lease(), { concurrency: 1 }, () => right(1))
  function readRows<T, R, N>(rows: AsyncGenerator<T, R, N | undefined>) {
    return consume(rows, { each() {} })
  }
  void readRows(optional())
  void consume(
    (async function* () {
      yield { _tag: 'Owned' }
    })(),
    { each() {} },
  )

  const child = s.fork(() => right(42))
  // @ts-expect-error a fork is a step, not a source of items
  void consume(child, { each() {} })
  // @ts-expect-error forks cannot implicitly hand off their exit
  child.then(() => {})
  // @ts-expect-error selecting an outcome requires an explicit join
  void all([child])
  // @ts-expect-error use child.join() for a native promise
  void child.finally(() => {})
  const job = capture(Promise.resolve(right(42)))
  const step = attempt(() => 1)
  const file = resource(() => new DisposableStack())
  // @ts-expect-error a delegated success is returned, never emitted as a chunk
  void consume(job, { each() {} })
  // @ts-expect-error a lazy step isn't a stream
  void consume(step, { each() {} })
  // @ts-expect-error no worker would receive the success value
  s.forkEach(right(1), { concurrency: 1 }, () => right(1))
  // @ts-expect-error an acquisition must be delegated
  s.select({ bad: () => acquire(() => new DisposableStack()) })
  const source = () => job
  // @ts-expect-error promises of outcomes are not broadcast sources
  void s.broadcast(source, {}, { maxLag: 1 })
  // @ts-expect-error descriptions are not input sequences
  s.forkEach(file, { concurrency: 1 }, () => right(1))
  // @ts-expect-error a delegated description is not an async stream
  void consume(file, { each() {} })
  // @ts-expect-error a sequential driver cannot open a description
  void either(async function* () {
    return yield* file
  })
  // @ts-expect-error bytes must arrive in chunks
  void bytes(job)
}

const restore = recover(Promise.resolve(missingAccount(undefined)), {
  Missing: async () => right(42),
})
assert(isRight(await restore))

// @ts-expect-error a synchronous builder must delegate resource or outcome steps
resource(function* () {
  yield 1
})

// A nested yield* passes the return slot to its caller without inspection.
export function generatorReturns(s: import('@big-time/yeet').ScopeSignal) {
  function* sync() {
    yield* right(0)
    return left('missing')
  }
  async function* task() {
    yield* right(0)
    return left('missing')
  }
  // @ts-expect-error retry takes the body before its options
  void retry({ attempts: 2, on: [] }, async function* () {
    return yield* right(1)
  })
  // @ts-expect-error a generator must delegate a refusal
  void either(sync)
  // @ts-expect-error no implicit success wrapper either
  void either(function* () {
    yield* right(0)
    return right(1)
  })
  // @ts-expect-error check the whole union of return branches
  void either(async function* () {
    yield* right(0)
    return s.aborted ? 1 : left('bad')
  })
  // @ts-expect-error no implicit outcome returns at the scope boundary
  void scoped(task)
  // @ts-expect-error a time budget does not change generator semantics
  void deadline({ ms: 1 }, task)
  // @ts-expect-error retries run the same generator
  void retry(task, { attempts: 1, on: [] })
  // @ts-expect-error a builder returns only a successful value
  void resource(sync)
  // @ts-expect-error an async builder must delegate its failures
  void resource(task)
  // @ts-expect-error a row generator must be wrapped as data
  void resource(async function* () {
    yield 42
  })
  // @ts-expect-error a task generator delegates its failures
  void s.fork(task)
  // @ts-expect-error a monitor generator delegates its failures
  void spawn(task)
  // @ts-expect-error named groups check each generator
  void s.forkAll({ bad: task })
  // @ts-expect-error a promise must not hide a generator return
  void s.fork(async () => task())
  // @ts-expect-error a sibling carrying data cannot mask an invalid generator
  void s.forkAll({ ok: () => right(1), bad: task })
  // @ts-expect-error tuple groups check each generator
  void s.forkFirst([task])
  // @ts-expect-error race tasks use the same return rule
  void s.forkRace([task])
  // @ts-expect-error workers also delegate their failures
  void s.forkEach([0], { concurrency: 1 }, task)
  async function* rows() {
    yield 0
  }
  // @ts-expect-error stream generators delegate failures
  void consume(rows(), { each: task })
  // @ts-expect-error broadcast consumers also delegate failures
  void s.broadcast(rows, { bad: task }, { maxLag: 1 })
  const data = left('missing')
  void s.fork<never, typeof data>(() => right(data))
  void either(function* () {
    yield* right(0)
    return { data }
  })
}

export function delegationOnly(s: import('@big-time/yeet').ScopeSignal) {
  // @ts-expect-error a signal cannot choose the owner of an acquisition
  s.acquire(() => new DisposableStack())
  // @ts-expect-error dependent tasks belong to the delegating scope
  s.spawn(() => right(1))
  const open = () => right(Promise.resolve(42 as const))
  const options = {
    release: (raw: Promise<42>) => left({ _tag: 'Flush', raw }),
  }
  const step = acquire(open, options)
  const leaf = resource(open, options)
  const launch = spawn(() => left('Lost'))
  // @ts-expect-error a manual pull could hide Flush from the enclosing Exit
  void step.next()
  // @ts-expect-error descriptions have the same delegation-only contract
  void leaf.return()
  // @ts-expect-error a manual launch could hide Lost
  void launch.next()
  const task = spawn(async function* () {
    return yield* right(1)
  })
  // @ts-expect-error generator tasks also require delegation
  void task.throw('stop')
  return async function* () {
    const a = yield* step
    const b = yield* leaf
    const c = yield* attempt(open)
    const d = yield* resource(function* () {
      return yield* leaf
    })
    const same: Check<
      Same<[typeof a, typeof b, typeof c, typeof d], [42, 42, 42, 42]>
    > = true
    yield* launch
    return same
  }
}

export function ownershipChecks(s: import('@big-time/yeet').ScopeSignal) {
  async function* lease() {
    return yield* acquire(() => 1, { release: () => left('Jam') })
  }
  async function* monitor() {
    yield* spawn(() => left('Expired'))
  }
  // @ts-expect-error a joined operation cannot hide the unjoined monitor
  void either(async function* () {
    yield* spawn(() => left('Lost'))
    return yield* s.fork(() => left('Lost'))
  })
  // @ts-expect-error an acquire is still owned alongside identical unowned errors
  void either(async function* () {
    yield* s.fork(async function* () {
      return yield* acquire(() => 1, { release: () => left('jam') })
    })
    return yield* acquire(() => 1, { release: () => left('jam') })
  })
  // @ts-expect-error a sequential runner cannot close a borrowed owner's lease
  void either(lease)
  // @ts-expect-error a monitor can fail after this helper returns
  void either(monitor)
  // @ts-expect-error combining steps cannot erase ownership
  void either(async function* () {
    if (s.aborted) return yield* left('Stopped')
    yield* monitor()
    return yield* lease()
  })
  async function* rows() {
    yield 1
  }
  // @ts-expect-error a sequential consumer cannot join the monitor
  void consume(rows(), { each: monitor })
  // @ts-expect-error returning a live failure bypasses delegation
  void resource(async function* () {
    yield* spawn(() => left('Expired'))
    return left('Miss')
  })
  const press = resource(async function* () {
    yield* spawn(() => left('Expired'))
    return yield* acquire(() => 1, { release: () => left('Jam') })
  })
  const check: Check<
    Same<typeof press, import('@big-time/yeet').Resource<'Expired', 1, 'Jam'>>
  > = true
  return check
}
