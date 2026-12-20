import type { TraceEvent, TraceSnapshot } from './diagnostics.ts'

/** One root operation and the transitions that explain its outcome.
 * The chain starts at the failed root. Successful and pending roots have no
 * failure chain. Counts and lists cover only the retained portion of the tree.
 */
export type RootExplanation = {
  readonly root: TraceEvent
  readonly outcome: 'pending' | 'success' | 'failure' | 'unknown'
  readonly chain: readonly TraceEvent[]
  /** Earliest linked failure or transition. Missing when its cause was evicted. */
  readonly origin: TraceEvent | undefined
  readonly cancellations: readonly TraceEvent[]
  readonly releases: readonly TraceEvent[]
  readonly failedReleases: readonly TraceEvent[]
}

/** One report per visible root, in launch order, plus a printable summary. */
export type TraceExplanation = {
  readonly roots: readonly RootExplanation[]
  readonly dropped: number
  readonly summary: string
}

type History = {
  root: TraceEvent
  cancellations: TraceEvent[]
  releases: TraceEvent[]
}

function describe(history: History, snapshot: TraceSnapshot): RootExplanation {
  const { root, cancellations, releases } = history
  const outcome =
    root.phase === 'start' ||
    root.phase === 'closing' ||
    root.phase === 'cancel'
      ? 'pending'
      : root.phase
  const chain: TraceEvent[] = []
  let origin: TraceEvent | undefined
  // Follow explicit links only. The first failure by time may have been
  // recovered, or may belong to another concurrent root.
  if (outcome === 'failure') {
    let event: TraceEvent = root
    for (;;) {
      chain.push(event)
      if (event.cause === undefined) {
        origin = event
        break
      }
      const previous: TraceEvent | undefined =
        snapshot.events[event.cause - snapshot.dropped - 1]
      if (!previous || previous.id !== event.cause || previous.id >= event.id)
        break
      event = previous
    }
  }
  return {
    root,
    outcome,
    chain,
    origin,
    cancellations,
    releases,
    failedReleases: releases.filter((e) => e.phase === 'failure'),
  }
}

function title(event: TraceEvent) {
  const name = event.label ?? event.name
  return name === undefined
    ? `${event.kind} #${event.operation}`
    : JSON.stringify(name)
}

function summary(report: RootExplanation) {
  const { root, outcome, origin, cancellations, releases, failedReleases } =
    report
  const lines = [`${title(root)} · ${outcome}`]
  if (outcome === 'failure') {
    const tag = origin?.primaryTag ?? origin?.tag ?? root.primaryTag ?? root.tag
    const reason = tag === undefined ? 'Failure' : JSON.stringify(tag)
    lines.push(
      origin
        ? `  ${reason} in ${title(origin)}`
        : `  ${reason} · earlier cause unavailable`,
    )
  }
  if (cancellations.length)
    lines.push(`  Cancellation requests · ${cancellations.length}`)
  if (releases.length)
    lines.push(
      `  Releases · ${releases.length - failedReleases.length} succeeded, ${failedReleases.length} failed`,
    )
  for (const event of failedReleases)
    lines.push(`  Release failed in ${title(event)}`)
  return lines.join('\n')
}

/**
 * Summarize each root operation, tracing its outcome to observed causes,
 * cancellations and release failures. Evicted history can leave gaps.
 *
 * @param snapshot - Recorded events and pending operations from `trace.snapshot()`.
 *
 * @example
 * ```ts
 * const trace = createTrace()
 * await scoped(trace.signal, async function* () { return 1 })
 * const report = explain(trace.snapshot())
 * console.log(report.summary)
 * ```
 */
export function explain(snapshot: TraceSnapshot): TraceExplanation {
  // The recording is a contiguous suffix. The start event itself gives
  // ownership, so we only index missing starts and visible roots.
  const missing = new Map<number, TraceEvent>()
  const histories = new Map<number, History>()
  function observe(event: TraceEvent) {
    if (event.operation <= snapshot.dropped) missing.set(event.operation, event)
    if (event.parent === null)
      histories.set(event.operation, {
        root: event,
        cancellations: [],
        releases: [],
      })
  }
  for (const entry of snapshot.pending) observe(entry)
  for (const event of snapshot.events) observe(event)
  for (const event of snapshot.events) {
    const cancel = event.phase === 'cancel'
    const release =
      event.kind === 'release' &&
      (event.phase === 'success' || event.phase === 'failure')
    if (!cancel && !release) continue
    let current: TraceEvent | undefined = event
    while (current && current.parent !== null) {
      const parent: number = current.parent
      if (parent >= current.operation) break
      current =
        missing.get(parent) ?? snapshot.events[parent - snapshot.dropped - 1]
    }
    const owner = current && histories.get(current.operation)
    if (!owner) continue
    if (cancel) owner.cancellations.push(event)
    else owner.releases.push(event)
  }
  const roots = Array.from(histories.values(), (history) =>
    describe(history, snapshot),
  ).sort((a, b) => a.root.operation - b.root.operation)
  const lines = roots.map(summary)
  if (snapshot.dropped)
    lines.unshift(`${snapshot.dropped} earlier events omitted`)
  return { roots, dropped: snapshot.dropped, summary: lines.join('\n') }
}
